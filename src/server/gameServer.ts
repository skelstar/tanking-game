/**
 * The authoritative game server: it runs the Sim at TICK_RATE and broadcasts snapshots over WebSockets.
 * Clients send inputs. The server validates them, applies them, and decides everything (movement, hits, damage).
 *
 * The server may use timers and the network: it drives the sim, but the sim itself stays pure.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { DT, TICK_RATE } from '../sim/constants';
import type { TankInput } from '../sim/input';
import { spawnPlayer, spawnTargets } from '../sim/scenario';
import { Sim, type SimEvent } from '../sim/world';
import {
  DEFAULT_PORT, MAX_CLIENT_MESSAGE_BYTES, WS_PATH, PROTOCOL_VERSION, SNAPSHOT_EVERY_TICKS,
  encodeSnapshot, parseClientMessage, type ServerMessage,
} from '../net/protocol';

export interface GameServerOptions {
  port?: number; // 0 picks a free port
  host?: string;
  seed?: number;
  maxPlayers?: number;
  /** Artificial one-way delay added to every message in both directions, for testing how lag feels. */
  lagMs?: number;
  /** Random extra delay (0..jitterMs) per message. Messages are never reordered. */
  jitterMs?: number;
  /**
   * Folder of the built client (`dist/`). If set, the server also serves the game page itself,
   * so one process (or one container) is the whole game.
   */
  staticDir?: string;
  log?: (msg: string) => void;
}

export interface GameServer {
  readonly port: number;
  readonly sim: Sim;
  readonly playerCount: number;
  close(): Promise<void>;
}

/** Inputs older than this are ignored and the tank coasts to a stop (for example if a client stalls). */
const INPUT_TIMEOUT_MS = 1000;
/** Rate limit per client: a token bucket refilled at RATE_PER_SEC, holding up to RATE_BURST. */
const RATE_PER_SEC = 150;
const RATE_BURST = 300;
/** A client that sends this many rejected (over-limit or malformed) messages is disconnected. */
const MAX_REJECTED = 500;

interface Client {
  ws: WebSocket;
  tankId: number;
  slot: number;
  input: TankInput | null;
  /** Set if any input since the last tick asked to fire, so a quick click between ticks isn't lost. */
  fireLatch: boolean;
  lastInputAt: number;
  tokens: number;
  lastRefill: number;
  rejected: number;
  /** Lag simulation: the earliest time the next message may be delivered, in each direction. */
  nextOut: number;
  nextIn: number;
}

export async function createGameServer(opts: GameServerOptions = {}): Promise<GameServer> {
  const seed = opts.seed ?? 1234;
  const maxPlayers = opts.maxPlayers ?? 8;
  const lagMs = opts.lagMs ?? 0;
  const jitterMs = opts.jitterMs ?? 0;
  const log = opts.log ?? (() => {});

  const sim = await Sim.create(seed);
  spawnTargets(sim);
  const clients = new Map<WebSocket, Client>();
  let pendingEvents: SimEvent[] = [];

  /** Run `fn` after the simulated lag, keeping messages in order. */
  const delayed = (c: Client, dir: 'nextOut' | 'nextIn', fn: () => void) => {
    if (lagMs === 0 && jitterMs === 0) return fn();
    const now = performance.now();
    const at = Math.max(c[dir], now + lagMs + Math.random() * jitterMs);
    c[dir] = at;
    setTimeout(fn, at - now);
  };
  const send = (c: Client, msg: ServerMessage | string) => {
    const data = typeof msg === 'string' ? msg : JSON.stringify(msg);
    delayed(c, 'nextOut', () => {
      if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
    });
  };

  // One HTTP server: the game page (if staticDir is set), a health check, and the WebSocket endpoint at WS_PATH.
  const staticDir = opts.staticDir ? resolve(opts.staticDir) : null;
  const http = createServer((req, res) => {
    handleHttp(req, res, staticDir).catch(() => {
      res.writeHead(500).end();
    });
  });
  const wss = new WebSocketServer({ server: http, path: WS_PATH, maxPayload: MAX_CLIENT_MESSAGE_BYTES });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(opts.port ?? DEFAULT_PORT, opts.host, resolve);
  });

  wss.on('connection', (ws, req) => {
    if (clients.size >= maxPlayers) {
      ws.send(JSON.stringify({ t: 'full' } satisfies ServerMessage));
      ws.close(1013, 'server full');
      return;
    }
    const used = new Set([...clients.values()].map((c) => c.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    const tank = spawnPlayer(sim, slot);
    const now = performance.now();
    const c: Client = {
      ws, tankId: tank.id, slot, input: null, fireLatch: false, lastInputAt: 0,
      tokens: RATE_BURST, lastRefill: now, rejected: 0, nextOut: 0, nextIn: 0,
    };
    clients.set(ws, c);
    log(`join  tank ${tank.id} (slot ${slot}) from ${req.socket.remoteAddress}, ${clients.size} player(s)`);
    send(c, { t: 'welcome', version: PROTOCOL_VERSION, seed, tankId: tank.id, tickRate: TICK_RATE });

    ws.on('message', (data, isBinary) => {
      // Rate limit before doing any work on the message.
      const t = performance.now();
      c.tokens = Math.min(RATE_BURST, c.tokens + ((t - c.lastRefill) / 1000) * RATE_PER_SEC);
      c.lastRefill = t;
      const msg = !isBinary && c.tokens >= 1 ? parseClientMessage(data.toString()) : null;
      if (!msg) {
        if (++c.rejected > MAX_REJECTED) {
          log(`kick  tank ${c.tankId}: too many rejected messages`);
          ws.close(1008, 'too many invalid or excess messages');
        }
        return;
      }
      c.tokens -= 1;
      delayed(c, 'nextIn', () => {
        if (msg.t === 'ping') send(c, { t: 'pong', id: msg.id });
        else {
          c.input = msg.input;
          c.fireLatch ||= msg.input.fire;
          c.lastInputAt = performance.now();
        }
      });
    });

    ws.on('close', () => {
      clients.delete(ws);
      sim.removeTank(c.tankId);
      log(`leave tank ${c.tankId}, ${clients.size} player(s)`);
    });
    ws.on('error', () => ws.terminate());
  });

  const tick = () => {
    const now = performance.now();
    const inputs = new Map<number, TankInput>();
    for (const c of clients.values()) {
      if (c.input && now - c.lastInputAt < INPUT_TIMEOUT_MS) inputs.set(c.tankId, { ...c.input, fire: c.input.fire || c.fireLatch });
      c.fireLatch = false;
    }
    sim.step(inputs);
    pendingEvents.push(...sim.lastEvents);
    if (sim.tick % SNAPSHOT_EVERY_TICKS === 0) {
      const data = JSON.stringify(encodeSnapshot(sim.snapshot(), pendingEvents));
      pendingEvents = [];
      for (const c of clients.values()) send(c, data);
    }
  };

  // Fixed-rate loop: a fast timer checks an accumulator, so ticks stay on schedule despite timer jitter.
  let last = performance.now();
  let acc = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    acc += now - last;
    last = now;
    if (acc > 250) acc = DT * 1000; // after a long stall (such as a debugger pause), don't try to catch up
    while (acc >= DT * 1000) {
      tick();
      acc -= DT * 1000;
    }
  }, 2);

  const address = http.address();
  const port = typeof address === 'object' && address ? address.port : (opts.port ?? DEFAULT_PORT);
  log(
    `listening on http://${opts.host ?? '0.0.0.0'}:${port} (WebSocket ${WS_PATH})  seed ${seed}` +
      (staticDir ? `  serving ${staticDir}` : '  (no client files: run the client with Vite)') +
      (lagMs || jitterMs ? `  lag ${lagMs}+${jitterMs} ms each way` : ''),
  );

  return {
    port,
    sim,
    get playerCount() {
      return clients.size;
    },
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(timer);
        for (const c of clients.values()) c.ws.terminate();
        wss.close(() => {
          http.close(() => {
            sim.dispose();
            resolve();
          });
          http.closeAllConnections();
        });
      }),
  };
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

/** GET /healthz for probes, and static files from `staticDir` (falling back to index.html). */
async function handleHttp(req: IncomingMessage, res: ServerResponse, staticDir: string | null): Promise<void> {
  const path = decodeURIComponent((req.url ?? '/').split('?')[0]);
  if (path === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    return;
  }
  if (!staticDir || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(404).end();
    return;
  }
  // Resolve inside staticDir only: normalising first strips any "../" that would escape it.
  let file = join(staticDir, normalize(path).replace(/^([/\\]*\.\.)+/, ''));
  if (!file.startsWith(staticDir)) {
    res.writeHead(403).end();
    return;
  }
  const info = await stat(file).catch(() => null);
  if (!info || info.isDirectory()) file = join(staticDir, 'index.html');
  const body = await readFile(file).catch(() => null);
  if (!body) {
    res.writeHead(404).end();
    return;
  }
  // Vite puts a content hash in asset file names, so those can be cached for good. index.html must not be.
  const cache = file.includes(`${join(staticDir, 'assets')}`) ? 'public, max-age=31536000, immutable' : 'no-cache';
  res.writeHead(200, { 'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': cache });
  res.end(req.method === 'HEAD' ? undefined : body);
}
