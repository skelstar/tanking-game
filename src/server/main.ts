/**
 * Start the game server.
 *   npm run server
 * Environment variables: PORT (default 8080), HOST, SEED, LAG_MS and JITTER_MS (artificial lag, one way),
 * STATIC_DIR (the built client to serve, such as ./dist; the container sets it).
 */
import { createGameServer } from './gameServer';
import { DEFAULT_PORT } from '../net/protocol';

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

const server = await createGameServer({
  port: num(process.env.PORT, DEFAULT_PORT),
  host: process.env.HOST || undefined,
  seed: num(process.env.SEED, 1234),
  lagMs: num(process.env.LAG_MS, 0),
  jitterMs: num(process.env.JITTER_MS, 0),
  staticDir: process.env.STATIC_DIR || undefined,
  log: (m) => console.log(`${new Date().toISOString().slice(11, 19)}  ${m}`),
});

const shutdown = async () => {
  console.log('shutting down');
  await server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
