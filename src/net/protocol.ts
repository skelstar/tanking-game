/**
 * The wire protocol between the browser client (or a bot) and the game server: JSON over a WebSocket.
 *
 * Snapshots are compact: tanks and shells are sent as arrays of rounded numbers rather than objects.
 * Use encodeSnapshot() and decodeSnapshot() on each side, and never hand-build the arrays.
 * Client messages are untrusted: the server runs every one through parseClientMessage().
 */
import type { TankInput } from '../sim/input';
import type { TankState } from '../sim/tank';
import type { ShellState, SimEvent, SimSnapshot } from '../sim/world';

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 8080;
/** The WebSocket endpoint's path, on the same host and port as the game page. */
export const WS_PATH = '/ws';
/** The server sends a snapshot every this many ticks (30 per second at 60 ticks per second). */
export const SNAPSHOT_EVERY_TICKS = 2;
/** The largest client message the server accepts, in bytes. */
export const MAX_CLIENT_MESSAGE_BYTES = 1024;

// ---- Client to server ----

export type ClientMessage =
  | { t: 'input'; input: TankInput }
  | { t: 'ping'; id: number };

// ---- Server to client ----

export interface WelcomeMessage {
  t: 'welcome';
  version: number;
  seed: number;
  tankId: number;
  tickRate: number;
}

/** Packed tank: [id, x, y, z, yaw, pitch, roll, turretYaw, gunPitch, speed, hp, alive (1/0), reload, respawnTimer]. */
export type PackedTank = number[];
/** Packed shell: [id, x, y, z]. */
export type PackedShell = number[];

export interface SnapshotMessage {
  t: 'snap';
  tick: number;
  tanks: PackedTank[];
  shells: PackedShell[];
  /** Every event from the ticks since the previous snapshot, in order. */
  events: SimEvent[];
}

export type ServerMessage = WelcomeMessage | SnapshotMessage | { t: 'pong'; id: number } | { t: 'full' };

// ---- Encoding ----

/** Positions to 1 cm, angles to 0.001 rad (0.06°), everything else to 0.01. */
const cm = (v: number) => Math.round(v * 100) / 100;
const mrad = (v: number) => Math.round(v * 1000) / 1000;

export function encodeSnapshot(snap: SimSnapshot, events: SimEvent[]): SnapshotMessage {
  return {
    t: 'snap',
    tick: snap.tick,
    tanks: snap.tanks.map((s) => [
      s.id, cm(s.x), cm(s.y), cm(s.z), mrad(s.yaw), mrad(s.pitch), mrad(s.roll), mrad(s.turretYaw), mrad(s.gunPitch),
      cm(s.speed), cm(s.hp), s.alive ? 1 : 0, cm(s.reload), cm(s.respawnTimer),
    ]),
    shells: snap.shells.map((s) => [s.id, cm(s.x), cm(s.y), cm(s.z)]),
    events: events.map(roundEvent),
  };
}

export function decodeSnapshot(m: SnapshotMessage): SimSnapshot {
  return {
    tick: m.tick,
    tanks: m.tanks.map((a): TankState => ({
      id: a[0], x: a[1], y: a[2], z: a[3], yaw: a[4], pitch: a[5], roll: a[6], turretYaw: a[7], gunPitch: a[8],
      speed: a[9], hp: a[10], alive: a[11] === 1, reload: a[12], respawnTimer: a[13],
    })),
    shells: m.shells.map((a): ShellState => ({ id: a[0], x: a[1], y: a[2], z: a[3] })),
    events: m.events,
  };
}

function roundEvent(e: SimEvent): SimEvent {
  switch (e.type) {
    case 'fire':
    case 'explode':
      return { ...e, x: cm(e.x), y: cm(e.y), z: cm(e.z) };
    case 'damage':
      return { ...e, amount: cm(e.amount), hp: cm(e.hp) };
    default:
      return e;
  }
}

// ---- Validation ----

/**
 * Parse an untrusted client message. Returns null for anything malformed. Number ranges are clamped later by
 * the sim's sanitizeInput(), so this only checks shape and types.
 */
export function parseClientMessage(raw: string): ClientMessage | null {
  if (raw.length > MAX_CLIENT_MESSAGE_BYTES) return null;
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null) return null;
  const o = m as Record<string, unknown>;
  if (o.t === 'ping') return typeof o.id === 'number' && Number.isFinite(o.id) ? { t: 'ping', id: o.id } : null;
  if (o.t === 'input') {
    const i = o.input as Record<string, unknown> | null;
    if (typeof i !== 'object' || i === null) return null;
    const num = (v: unknown) => (typeof v === 'number' ? v : 0);
    return {
      t: 'input',
      input: { throttle: num(i.throttle), steer: num(i.steer), aimYaw: num(i.aimYaw), aimPitch: num(i.aimPitch), fire: i.fire === true },
    };
  }
  return null;
}
