import { clamp, wrapAngle } from './math';

/** One tick of control input for one tank. This is what clients will send to the server. */
export interface TankInput {
  /** -1 (full reverse) .. 1 (full forward). */
  throttle: number;
  /** -1 (turn right) .. 1 (turn left). */
  steer: number;
  /** World-space yaw the turret should point toward (radians). */
  aimYaw: number;
  /** World-space elevation the gun should point at (radians, positive is up). */
  aimPitch: number;
  /** Fire when loaded. Holding it fires every reload. */
  fire: boolean;
}

export const NEUTRAL_INPUT: Readonly<TankInput> = { throttle: 0, steer: 0, aimYaw: 0, aimPitch: 0, fire: false };

const finite = (v: unknown, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

/** Clamp and validate untrusted input. The sim calls this on every input. */
export function sanitizeInput(raw: Partial<TankInput> | undefined, fallbackAimYaw = 0, fallbackAimPitch = 0): TankInput {
  if (!raw) return { ...NEUTRAL_INPUT, aimYaw: fallbackAimYaw, aimPitch: fallbackAimPitch };
  return {
    throttle: clamp(finite(raw.throttle, 0), -1, 1),
    steer: clamp(finite(raw.steer, 0), -1, 1),
    aimYaw: wrapAngle(finite(raw.aimYaw, fallbackAimYaw)),
    aimPitch: clamp(finite(raw.aimPitch, fallbackAimPitch), -Math.PI / 2, Math.PI / 2),
    fire: raw.fire === true,
  };
}
