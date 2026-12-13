/**
 * The standard practice scenario: where players spawn and where the target tanks stand.
 * The server and offline mode both use this, so the two set up the same game.
 */
import { findSpawnSpot } from './map';
import type { Sim } from './world';

/** Player spawn slots around the origin (the flat spawn area). The nth player to join gets slot n. */
export const PLAYER_SLOTS: [number, number][] = [
  [0, 0], [8, -6], [-8, -6], [0, -12], [16, -4], [-16, -4], [8, -18], [-8, -18],
];

/** Target tanks: rough positions. Each is moved to the nearest clear, dry, gentle spot. */
export const TARGET_SPOTS: [number, number][] = [
  [12, 22], [-18, 14], [45, 35], [-60, -25], [25, -70], [-35, 85], [95, 5], [-110, 60], [70, 120], [140, -90],
];

export function spawnTargets(sim: Sim): void {
  for (const [x, z] of TARGET_SPOTS) {
    const spot = findSpawnSpot(sim.map, x, z);
    // Face roughly toward spawn, so targets show their sides and fronts.
    sim.spawnTank(spot.x, spot.z, Math.atan2(-spot.x, -spot.z) + 0.6);
  }
}

/** Spawn a player tank in slot `slot` (wrapping round if there are more players than slots). */
export function spawnPlayer(sim: Sim, slot: number) {
  const [x, z] = PLAYER_SLOTS[slot % PLAYER_SLOTS.length];
  return sim.spawnTank(x, z, 0);
}
