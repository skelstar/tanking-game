/**
 * Network smoke test: start a real server in-process and check it through headless bot clients.
 *   npm run net:smoke
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGameServer } from '../src/server/gameServer';
import { TARGET_SPOTS } from '../src/sim/scenario';
import { Bot } from './botClient';
import { NetSession } from '../src/client/session';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) { console.error('FAIL:', msg); process.exit(1); }
  console.log('ok  ', msg);
}

const server = await createGameServer({ port: 0, maxPlayers: 4 });
const url = `ws://127.0.0.1:${server.port}/ws`;

// Two players join.
const a = await Bot.connect(url);
const b = await Bot.connect(url);
assert(a.seed === 1234 && a.tankId !== b.tankId, `welcome: seed ${a.seed}, distinct tanks ${a.tankId} and ${b.tankId}`);

// A drives forward, and B sends neutral input.
a.input = { throttle: 1, steer: 0, aimYaw: 0, aimPitch: 0.02, fire: false };
a.start(false);
b.start(false);
const t0 = performance.now(), s0 = a.snapshots, bytes0 = a.bytes;
await sleep(2000);
const secs = (performance.now() - t0) / 1000;
const rate = (a.snapshots - s0) / secs;
assert(rate > 27 && rate < 33, `snapshots arrive at ~30/s (${rate.toFixed(1)}/s, ${((a.bytes - bytes0) / (a.snapshots - s0)).toFixed(0)} bytes each)`);
const ids = new Set(a.latest!.tanks.map((t) => t.id));
assert(ids.has(a.tankId) && ids.has(b.tankId) && ids.size === 2 + TARGET_SPOTS.length,
  `snapshot holds both players and ${TARGET_SPOTS.length} targets (${ids.size} tanks)`);
const me = a.me!;
assert(Math.hypot(me.x, me.z) > 5, `A drove forward under server control (now ${Math.hypot(me.x, me.z).toFixed(1)} m from spawn)`);

// Firing: a single fire message must produce a fire event for A.
a.input = { ...a.input, throttle: 0, fire: true };
await sleep(100);
a.input = { ...a.input, fire: false };
await sleep(300);
assert(a.events.some((e) => e.type === 'fire' && e.tankId === a.tankId), 'A fired: the server sent a fire event');

// Garbage and hostile values must not crash the server or corrupt the sim.
for (const junk of ['not json', '{}', '{"t":"input"}', '{"t":"input","input":{"throttle":"x","steer":null,"aimYaw":1e999}}', '[1,2,3]', '{"t":"ping","id":"x"}']) a.send(junk);
await sleep(300);
const after = a.me!;
assert(!a.closed && [after.x, after.y, after.z, after.yaw, after.turretYaw].every(Number.isFinite), 'malformed messages are ignored, and A stays connected with a sane state');

// An oversized message closes that connection.
const big = await Bot.connect(url);
big.send('{"t":"ping","id":1,"pad":"' + 'x'.repeat(5000) + '"}');
await sleep(300);
assert(big.closed, 'a message over the size limit closes the connection');

// Flooding gets the client kicked.
const flood = await Bot.connect(url);
for (let i = 0; i < 2000; i++) flood.send('{"t":"ping","id":1}');
await sleep(500);
assert(flood.closed, 'a client flooding messages is disconnected');
assert(!a.closed && !b.closed, "the other players aren't affected");

// Server full: the cap is 4 and A and B are connected, so fill it and try one more.
const c = await Bot.connect(url);
const d = await Bot.connect(url);
let fullError = '';
await Bot.connect(url).then(() => {}, (e: Error) => (fullError = e.message));
assert(fullError.includes('full'), `a fifth player is turned away ("${fullError}")`);
c.close();
d.close();

// When B leaves, its tank disappears from everyone's snapshots.
b.close();
await sleep(300);
assert(!a.latest!.tanks.some((t) => t.id === b.tankId), "B's tank is removed when B disconnects");
a.close();
await sleep(100);
assert(server.playerCount === 0, 'server player count is back to 0');
await server.close();

// The browser's online session (NetSession) drives the game the same way: interpolation, mirror world, events.
// It only needs WebSocket and performance, which Node also provides.
{
  const srv = await createGameServer({ port: 0, lagMs: 20, jitterMs: 10 });
  const session = await NetSession.connect(`ws://127.0.0.1:${srv.port}/ws`);
  const zs: number[] = [];
  let fired = false;
  for (let f = 0; f < 120; f++) {
    // A 60 fps frame loop: drive straight ahead (+Z) and fire once, halfway through.
    const { tanks, events } = session.update(1 / 60, { throttle: 1, steer: 0, aimYaw: 0, aimPitch: 0.3, fire: f === 60 });
    const me = tanks.find((t) => t.id === session.playerId);
    if (me) zs.push(me.z);
    fired ||= events.some((e) => e.type === 'fire' && e.tankId === session.playerId);
    await sleep(1000 / 60);
  }
  const steps = zs.slice(1).map((z, i) => z - zs[i]);
  assert(zs.length > 90 && zs[zs.length - 1] - zs[0] > 5, `NetSession renders the player's tank moving (${(zs[zs.length - 1] - zs[0]).toFixed(1)} m over ${zs.length} frames)`);
  assert(steps.every((d) => d > -1e-6 && d < 0.5), `interpolation is smooth: never backwards, largest step ${Math.max(...steps).toFixed(3)} m per frame`);
  const mirror = session.world.tanks.get(session.playerId);
  assert(mirror && Math.abs(mirror.body.translation().z - zs[zs.length - 1]) < 1e-3, 'the mirror world tracks the rendered tank (for aiming raycasts)');
  assert(fired, 'the fire event reached the session in step with the rendered state');
  assert(session.status().startsWith('online  rtt'), `status: "${session.status()}"`);
  await srv.close();
  await sleep(100);
  assert(session.status().startsWith('DISCONNECTED'), 'the session notices when the server goes away');
}

// HTTP: the server serves the built client, a health check, and nothing outside the client folder.
{
  // The client folder is root/public. A secret file sits next to it, one level up, for the traversal check.
  const root = await mkdtemp(join(tmpdir(), 'tanks-static-'));
  const dir = join(root, 'public');
  await mkdir(join(dir, 'assets'), { recursive: true });
  await writeFile(join(root, 'secret.txt'), 'TOP-SECRET');
  await writeFile(join(dir, 'index.html'), '<!DOCTYPE html><title>tanks</title>');
  await writeFile(join(dir, 'assets', 'app-abc123.js'), 'console.log(1)');
  const srv = await createGameServer({ port: 0, staticDir: dir });
  const base = `http://127.0.0.1:${srv.port}`;
  const get = async (path: string) => {
    const r = await fetch(base + path);
    return { status: r.status, type: r.headers.get('content-type') ?? '', cache: r.headers.get('cache-control') ?? '', body: await r.text() };
  };
  const health = await get('/healthz');
  assert(health.status === 200 && health.body === 'ok', 'GET /healthz answers ok');
  const index = await get('/?server');
  assert(index.status === 200 && index.type.startsWith('text/html') && index.cache === 'no-cache', 'GET / serves index.html (not cached)');
  const asset = await get('/assets/app-abc123.js');
  assert(asset.status === 200 && asset.type.startsWith('text/javascript') && asset.cache.includes('immutable'), 'assets are served with long-lived caching');
  const fallback = await get('/some/page');
  assert(fallback.body.includes('<title>tanks</title>'), 'unknown paths fall back to index.html');
  // fetch() normalises "..", so send raw paths over a socket to test traversal properly.
  const raw = (path: string) => new Promise<string>((resolve) => {
    const sock = connect(srv.port, '127.0.0.1', () => sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let out = '';
    sock.on('data', (d) => (out += d));
    sock.on('end', () => resolve(out));
  });
  const control = await raw('/assets/app-abc123.js');
  assert(control.includes('console.log(1)'), 'raw-socket requests work (control for the traversal check)');
  const leaks = await Promise.all(['/../secret.txt', '/..%2fsecret.txt', '/assets/../../secret.txt', '/%2e%2e/secret.txt'].map(raw));
  assert(leaks.every((r) => !r.includes('TOP-SECRET')), "paths with .. can't read files outside the client folder");
  await srv.close();
  await rm(root, { recursive: true });
}

// Artificial lag adds to the round trip in both directions.
{
  const laggy = await createGameServer({ port: 0, lagMs: 50 });
  const bot = await Bot.connect(`ws://127.0.0.1:${laggy.port}/ws`);
  const rtts: number[] = [];
  for (let i = 0; i < 5; i++) {
    bot.ping();
    await sleep(250);
    if (bot.rtt !== null) rtts.push(bot.rtt);
  }
  const rtt = rtts.reduce((x, y) => x + y, 0) / rtts.length;
  assert(rtt > 95 && rtt < 140, `LAG_MS=50 gives a ~100 ms round trip (${rtt.toFixed(1)} ms)`);
  bot.close();
  await laggy.close();
}

console.log('\nnet smoke test passed');
process.exit(0);
