/**
 * Connect headless bots that drive around and fire, and report what they receive.
 *   npm run bot                     1 bot, ws://localhost:8080/ws, until Ctrl-C
 *   npm run bot -- 3 30             3 bots for 30 seconds
 *   npm run bot -- 2 0 wss://tanks.example.com/ws
 * Useful for reproducing bugs without playing by hand, and as moving targets.
 */
import { Bot } from './botClient';
import { DEFAULT_PORT, WS_PATH } from '../src/net/protocol';

const count = Number(process.argv[2] ?? 1);
const seconds = Number(process.argv[3] ?? 0);
const url = process.argv[4] ?? `ws://localhost:${DEFAULT_PORT}${WS_PATH}`;

const bots = await Promise.all(Array.from({ length: count }, () => Bot.connect(url)));
for (const b of bots) b.start(true);
console.log(`${bots.length} bot(s) connected to ${url}: tanks ${bots.map((b) => b.tankId).join(', ')}`);

let lastSnaps = 0, lastBytes = 0;
const report = setInterval(() => {
  const b = bots[0];
  const snaps = b.snapshots - lastSnaps, bytes = b.bytes - lastBytes;
  lastSnaps = b.snapshots;
  lastBytes = b.bytes;
  const me = b.me;
  console.log(
    `bot ${b.tankId}: ${(snaps / 5).toFixed(1)} snapshots/s, ${(bytes / 5 / 1024).toFixed(1)} KiB/s, ` +
      `rtt ${b.rtt?.toFixed(1) ?? '…'} ms, ${b.latest?.tanks.length ?? 0} tanks, ` +
      (me ? `at (${me.x.toFixed(0)}, ${me.z.toFixed(0)}) hp ${me.hp.toFixed(0)}` : 'no tank') +
      (bots.some((x) => x.closed) ? '  (a bot was disconnected)' : ''),
  );
}, 5000);

const stop = () => {
  clearInterval(report);
  for (const b of bots) b.close();
  setTimeout(() => process.exit(0), 100);
};
process.on('SIGINT', stop);
if (seconds > 0) setTimeout(stop, seconds * 1000);
