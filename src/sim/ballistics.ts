import { DT, GRAVITY } from './constants';

export interface Vec3 { x: number; y: number; z: number }

/** A shell in flight. Plain data, so it can be snapshotted. */
export interface Shell {
  id: number;
  ownerId: number;
  pos: Vec3;
  vel: Vec3;
  /** Seconds since firing. */
  age: number;
}

/** Shells older than this are removed, even if they hit nothing. */
export const SHELL_MAX_AGE = 10;

/**
 * Advance a shell's position and velocity by one tick, exactly for constant gravity.
 * Returns the movement this tick (the chord of the arc), which is what gets swept for hits.
 * Both live shells and predictImpact() use this, so a prediction matches the real shell.
 */
export function shellStep(pos: Vec3, vel: Vec3): { next: Vec3; nextVel: Vec3; seg: Vec3 } {
  const seg = { x: vel.x * DT, y: vel.y * DT - 0.5 * GRAVITY * DT * DT, z: vel.z * DT };
  return {
    next: { x: pos.x + seg.x, y: pos.y + seg.y, z: pos.z + seg.z },
    nextVel: { x: vel.x, y: vel.y - GRAVITY * DT, z: vel.z },
    seg,
  };
}

/**
 * Elevation (radians) to hit a target at horizontal distance `d` and height difference `dy`
 * with muzzle speed `v`, on the flatter of the two possible arcs. Returns null if out of range.
 * Used for the reticle's holdover marks (and later for AI aiming).
 */
export function solveLowArc(d: number, dy: number, v: number, g = GRAVITY): number | null {
  const v2 = v * v;
  const disc = v2 * v2 - g * (g * d * d + 2 * dy * v2);
  if (disc < 0) return null;
  return Math.atan2(v2 - Math.sqrt(disc), g * d);
}
