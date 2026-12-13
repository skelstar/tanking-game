import { createRng } from './rng';
import { WORLD_SIZE } from './constants';
import { generateTerrain, heightAt, type Terrain } from './terrain';

/** Obstacles are positioned by their centre (x, y, z). Bases are sunk into the terrain so no gaps show. */
export type Obstacle =
  | { kind: 'box'; x: number; y: number; z: number; yaw: number; hx: number; hy: number; hz: number }
  | { kind: 'rock'; x: number; y: number; z: number; radius: number; hy: number };

export interface MapDef {
  seed: number;
  size: number;
  terrain: Terrain;
  obstacles: Obstacle[];
}

/** Sink obstacle bases this far below the lowest ground point under them. */
const SINK = 0.4;
/** Don't place obstacles where the ground under them varies by more than this (in metres). */
const MAX_FOOTPRINT_DROP = 3;

/**
 * Generate the map from a seed. Server and clients call this with the same seed and
 * get identical results, so only the seed needs to go over the network.
 */
export function generateMap(seed: number): MapDef {
  const terrain = generateTerrain(seed, WORLD_SIZE);
  const rng = createRng(seed);
  const half = WORLD_SIZE / 2;
  const obstacles: Obstacle[] = [];
  const spawnClearRadius = 25;

  // Perimeter walls keep tanks inside the play area. The terrain tapers to height 0 at the edges.
  const wallH = 3, wallT = 1;
  obstacles.push(
    { kind: 'box', x: 0, y: wallH - SINK, z: half, yaw: 0, hx: half, hy: wallH, hz: wallT },
    { kind: 'box', x: 0, y: wallH - SINK, z: -half, yaw: 0, hx: half, hy: wallH, hz: wallT },
    { kind: 'box', x: half, y: wallH - SINK, z: 0, yaw: 0, hx: wallT, hy: wallH, hz: half },
    { kind: 'box', x: -half, y: wallH - SINK, z: 0, yaw: 0, hx: wallT, hy: wallH, hz: half },
  );

  const pickXZ = () => {
    for (;;) {
      const x = rng.range(-half + 10, half - 10);
      const z = rng.range(-half + 10, half - 10);
      if (x * x + z * z > spawnClearRadius * spawnClearRadius) return { x, z };
    }
  };

  /** Min and max ground height over footprint points given as offsets from (x, z). */
  const footprint = (x: number, z: number, pts: [number, number][]) => {
    let lo = Infinity, hi = -Infinity;
    for (const [dx, dz] of pts) {
      const h = heightAt(terrain, x + dx, z + dz);
      lo = Math.min(lo, h);
      hi = Math.max(hi, h);
    }
    return { lo, hi };
  };

  // Buildings and walls. A placement on ground that's too uneven is retried.
  for (let placed = 0, tries = 0; placed < 40 && tries < 400; tries++) {
    const { x, z } = pickXZ();
    const long = rng.next() < 0.4;
    const yaw = rng.range(0, Math.PI);
    const hx = long ? rng.range(6, 14) : rng.range(2, 6);
    const height = rng.range(1.5, 6); // above the highest ground point
    const hz = long ? rng.range(0.5, 1) : rng.range(2, 6);
    const c = Math.cos(yaw), s = Math.sin(yaw);
    // Footprint corners and centre, rotated by yaw (the same rotation as a Y-axis quaternion).
    const pts: [number, number][] = [[0, 0]];
    for (const [ax, az] of [[hx, hz], [-hx, hz], [hx, -hz], [-hx, -hz]]) pts.push([ax * c + az * s, -ax * s + az * c]);
    const { lo, hi } = footprint(x, z, pts);
    if (hi - lo > MAX_FOOTPRINT_DROP) continue;
    const base = lo - SINK, top = hi + height;
    obstacles.push({ kind: 'box', x, y: (base + top) / 2, z, yaw, hx, hy: (top - base) / 2, hz });
    placed++;
  }

  // Rocks.
  for (let placed = 0, tries = 0; placed < 60 && tries < 600; tries++) {
    const { x, z } = pickXZ();
    const radius = rng.range(1, 4);
    const height = rng.range(0.8, 3);
    const { lo, hi } = footprint(x, z, [[0, 0], [radius, 0], [-radius, 0], [0, radius], [0, -radius]]);
    if (hi - lo > MAX_FOOTPRINT_DROP) continue;
    const base = lo - SINK, top = hi + height;
    obstacles.push({ kind: 'rock', x, y: (base + top) / 2, z, radius, hy: (top - base) / 2 });
    placed++;
  }

  return { seed, size: WORLD_SIZE, terrain, obstacles };
}

/** Ground height at a world position. Tanks follow this height directly instead of resting on a collider. */
export function groundHeightAt(map: MapDef, x: number, z: number): number {
  return heightAt(map.terrain, x, z);
}
