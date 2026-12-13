/**
 * A headless game client for Node. It connects to the server, keeps the latest snapshot, and can drive itself.
 * It's used by the bot runner (scripts/bot.ts) and the network smoke test (scripts/net-smoke.ts).
 * Node 22+ has a global WebSocket, so it needs no extra dependency.
 */
import { DT } from '../src/sim/constants';
import type { TankInput } from '../src/sim/input';
import { createRng } from '../src/sim/rng';
import type { SimEvent, SimSnapshot } from '../src/sim/world';
import { decodeSnapshot, type ClientMessage, type ServerMessage } from '../src/net/protocol';

export class Bot {
  latest: SimSnapshot | null = null;
  snapshots = 0;
  bytes = 0;
  readonly events: SimEvent[] = [];
  rtt: number | null = null;
  closed = false;
  input: TankInput = { throttle: 0, steer: 0, aimYaw: 0, aimPitch: 0, fire: false };
  private timer: ReturnType<typeof setInterval> | null = null;

  private constructor(private readonly ws: WebSocket, readonly tankId: number, readonly seed: number) {
    ws.addEventListener('message', (e) => {
      const data = e.data as string;
      this.bytes += data.length;
      const m = JSON.parse(data) as ServerMessage;
      if (m.t === 'snap') {
        this.latest = decodeSnapshot(m);
        this.snapshots++;
        this.events.push(...m.events);
      } else if (m.t === 'pong') {
        this.rtt = performance.now() - m.id;
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      this.stop();
    });
  }

  static connect(url: string): Promise<Bot> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const onFirst = (e: MessageEvent) => {
        ws.removeEventListener('message', onFirst);
        const m = JSON.parse(e.data as string) as ServerMessage;
        if (m.t === 'welcome') resolve(new Bot(ws, m.tankId, m.seed));
        else reject(new Error(`server said ${m.t}`));
      };
      ws.addEventListener('message', onFirst);
      ws.addEventListener('error', () => reject(new Error(`can't connect to ${url}`)));
    });
  }

  /** This bot's tank in the latest snapshot. */
  get me() {
    return this.latest?.tanks.find((t) => t.id === this.tankId);
  }

  send(m: ClientMessage | string): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  }

  ping(): void {
    this.send({ t: 'ping', id: performance.now() });
  }

  /**
   * Send `this.input` every tick. With `wander`, also change it every couple of seconds using an RNG seeded
   * by `behaviourSeed`: drive, turn, swing the turret and fire now and then.
   */
  start(wander: boolean, behaviourSeed = this.tankId): void {
    const rng = createRng(behaviourSeed);
    let ticks = 0;
    this.timer = setInterval(() => {
      if (wander && ticks % 120 === 0) {
        this.input = {
          throttle: rng.next() < 0.8 ? 1 : -0.5,
          steer: rng.range(-1, 1),
          aimYaw: rng.range(-Math.PI, Math.PI),
          aimPitch: rng.range(0, 0.15),
          fire: false,
        };
      }
      const fire = wander && ticks % 180 === 90;
      this.send({ t: 'input', input: { ...this.input, fire: this.input.fire || fire } });
      if (ticks % 60 === 0) this.ping();
      ticks++;
    }, DT * 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  close(): void {
    this.stop();
    this.ws.close();
  }
}
