/**
 * A game session supplies interpolated states for rendering and accepts the player's input. Two kinds exist:
 *  - LocalSession (offline): runs the authoritative Sim in the browser, as in single-player.
 *  - NetSession (online): sends inputs to the server and plays back its snapshots.
 * main.ts doesn't care which one it has.
 */
import { DT } from '../sim/constants';
import type { TankInput } from '../sim/input';
import type { MapDef } from '../sim/map';
import { lerpAngle } from '../sim/math';
import { spawnPlayer, spawnTargets } from '../sim/scenario';
import { MEDIUM_TANK, type TankState } from '../sim/tank';
import { Sim, type ShellState, type SimEvent, type SimSnapshot } from '../sim/world';
import { decodeSnapshot, PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from '../net/protocol';

export interface FrameResult {
  tanks: TankState[];
  shells: ShellState[];
  /** Events that became due this frame, in order. */
  events: SimEvent[];
}

export interface Session {
  readonly map: MapDef;
  readonly playerId: number;
  /**
   * A world for read-only queries (raycast, predictImpact, a tank's muzzle). Offline it's the real sim.
   * Online it's a client-side mirror whose tanks are moved to the interpolated server states every frame.
   */
  readonly world: Sim;
  /** Call once per frame with the real frame time and this frame's input. */
  update(frameDt: number, input: TankInput): FrameResult;
  /** Short connection status for the HUD. */
  status(): string;
}

// ---------------------------------------------------------------------------------------------------------------
// Offline

export class LocalSession implements Session {
  readonly playerId: number;
  private prev: SimSnapshot;
  private curr: SimSnapshot;
  private acc = 0;

  private constructor(readonly world: Sim) {
    this.playerId = spawnPlayer(world, 0).id;
    spawnTargets(world);
    this.prev = this.curr = world.snapshot();
  }

  static async create(seed: number): Promise<LocalSession> {
    return new LocalSession(await Sim.create(seed));
  }

  get map() {
    return this.world.map;
  }

  update(frameDt: number, input: TankInput): FrameResult {
    // Fixed-timestep loop: the sim advances in DT steps, and rendering interpolates between the last two snapshots.
    this.acc += frameDt;
    const events: SimEvent[] = [];
    while (this.acc >= DT) {
      this.prev = this.curr;
      this.world.step(new Map([[this.playerId, input]]));
      this.curr = this.world.snapshot();
      events.push(...this.curr.events);
      this.acc -= DT;
    }
    const t = this.acc / DT;
    return { tanks: interpolateTanks(this.prev, this.curr, t), shells: interpolateShells(this.prev, this.curr, t), events };
  }

  status() {
    return 'offline';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Online

/**
 * How far behind the newest server state the client renders, in ms. Snapshots arrive every ~33 ms, so this
 * leaves room for one late or lost packet while always having two snapshots to interpolate between.
 */
const INTERP_DELAY_MS = 70;
const PING_INTERVAL_MS = 1000;

export class NetSession implements Session {
  private readonly snapshots: SimSnapshot[] = [];
  private readonly pendingEvents: { tick: number; event: SimEvent }[] = [];
  /** Estimated local time (ms) at which server tick 0 happened. tick * DT * 1000 + offset = local arrival time. */
  private clockOffset: number | null = null;
  private lastSent = 0;
  private fireLatch = false;
  private rtt: number | null = null;
  private lastPing = 0;
  private closed = false;

  private constructor(
    private readonly ws: WebSocket,
    readonly world: Sim,
    readonly playerId: number,
  ) {
    ws.addEventListener('message', (e) => this.onMessage(JSON.parse(e.data as string) as ServerMessage));
    ws.addEventListener('close', () => (this.closed = true));
  }

  /** Connect, wait for the welcome message, and build the mirror world from the seed it carries. */
  static async connect(url: string): Promise<NetSession> {
    const ws = new WebSocket(url);
    const welcome = await new Promise<Extract<ServerMessage, { t: 'welcome' }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer from ${url}`)), 5000);
      ws.addEventListener('message', function onFirst(e) {
        const m = JSON.parse(e.data as string) as ServerMessage;
        clearTimeout(timer);
        ws.removeEventListener('message', onFirst);
        if (m.t === 'welcome') resolve(m);
        else reject(new Error(m.t === 'full' ? 'server is full' : `unexpected message ${m.t}`));
      });
      ws.addEventListener('error', () => reject(new Error(`can't connect to ${url}`)));
      ws.addEventListener('close', () => reject(new Error(`connection to ${url} closed`)));
    });
    if (welcome.version !== PROTOCOL_VERSION) throw new Error(`protocol mismatch: server ${welcome.version}, client ${PROTOCOL_VERSION}`);
    const mirror = await Sim.create(welcome.seed);
    return new NetSession(ws, mirror, welcome.tankId);
  }

  get map() {
    return this.world.map;
  }

  private onMessage(m: ServerMessage): void {
    if (m.t === 'snap') {
      const snap = decodeSnapshot(m);
      // Clock sync: the least-delayed snapshot gives the best estimate of the offset. Let the estimate creep
      // upward slowly, so it can follow if the clocks drift apart.
      const sample = performance.now() - snap.tick * DT * 1000;
      this.clockOffset = this.clockOffset === null ? sample : Math.min(sample, this.clockOffset + 0.2);
      this.snapshots.push(snap);
      for (const event of snap.events) this.pendingEvents.push({ tick: snap.tick, event });
    } else if (m.t === 'pong') {
      const sample = performance.now() - m.id;
      this.rtt = this.rtt === null ? sample : this.rtt * 0.8 + sample * 0.2;
    }
  }

  private send(m: ClientMessage): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  update(_frameDt: number, input: TankInput): FrameResult {
    const now = performance.now();

    // Send input at most once per tick. A fire press between sends is latched so it isn't lost.
    this.fireLatch ||= input.fire;
    if (now - this.lastSent >= DT * 1000 - 1) {
      this.send({ t: 'input', input: { ...input, fire: this.fireLatch } });
      this.fireLatch = false;
      this.lastSent = now;
    }
    if (now - this.lastPing >= PING_INTERVAL_MS) {
      this.send({ t: 'ping', id: now });
      this.lastPing = now;
    }

    if (this.clockOffset === null || this.snapshots.length === 0) return { tanks: [], shells: [], events: [] };

    // Render INTERP_DELAY_MS behind the server's present, between the two snapshots around that moment.
    const renderTick = (now - this.clockOffset - INTERP_DELAY_MS) / (DT * 1000);
    while (this.snapshots.length > 2 && this.snapshots[1].tick <= renderTick) this.snapshots.shift();
    const a = this.snapshots[0];
    const b = this.snapshots[1] ?? a;
    const t = b.tick > a.tick ? Math.max(0, Math.min(1, (renderTick - a.tick) / (b.tick - a.tick))) : 1;
    const tanks = interpolateTanks(a, b, t);
    const shells = interpolateShells(a, b, t);

    // Release events whose tick is now on screen, so explosions appear when the shell gets there.
    const events: SimEvent[] = [];
    while (this.pendingEvents.length && this.pendingEvents[0].tick <= renderTick) events.push(this.pendingEvents.shift()!.event);

    this.syncMirror(tanks);
    return { tanks, shells, events };
  }

  /** Move the mirror world's tanks to what's on screen, so aiming raycasts hit what the player sees. */
  private syncMirror(tanks: TankState[]): void {
    const seen = new Set<number>();
    for (const s of tanks) {
      seen.add(s.id);
      const tank = this.world.tanks.get(s.id) ?? this.world.spawnTank(s.x, s.z, s.yaw, MEDIUM_TANK, s.id);
      tank.applyState(s);
    }
    for (const id of [...this.world.tanks.keys()]) if (!seen.has(id)) this.world.removeTank(id);
    this.world.refreshQueries();
  }

  status(): string {
    if (this.closed) return 'DISCONNECTED (reload to reconnect)';
    const players = this.snapshots.length ? '' : '  waiting for snapshots';
    return `online  rtt ${this.rtt === null ? '…' : Math.round(this.rtt)} ms${players}`;
  }
}

// ---------------------------------------------------------------------------------------------------------------

export function interpolateTanks(a: SimSnapshot, b: SimSnapshot, t: number): TankState[] {
  const before = new Map(a.tanks.map((s) => [s.id, s]));
  return b.tanks.map((s) => {
    const p = before.get(s.id);
    // Don't interpolate across a respawn: the tank teleports.
    if (!p || p.alive !== s.alive) return s;
    return {
      ...s,
      x: p.x + (s.x - p.x) * t,
      y: p.y + (s.y - p.y) * t,
      z: p.z + (s.z - p.z) * t,
      yaw: lerpAngle(p.yaw, s.yaw, t),
      pitch: p.pitch + (s.pitch - p.pitch) * t,
      roll: p.roll + (s.roll - p.roll) * t,
      turretYaw: lerpAngle(p.turretYaw, s.turretYaw, t),
      gunPitch: p.gunPitch + (s.gunPitch - p.gunPitch) * t,
      speed: p.speed + (s.speed - p.speed) * t,
    };
  });
}

export function interpolateShells(a: SimSnapshot, b: SimSnapshot, t: number): ShellState[] {
  const before = new Map(a.shells.map((s) => [s.id, s]));
  return b.shells.map((s) => {
    const p = before.get(s.id);
    if (!p) return s;
    return { id: s.id, x: p.x + (s.x - p.x) * t, y: p.y + (s.y - p.y) * t, z: p.z + (s.z - p.z) * t };
  });
}
