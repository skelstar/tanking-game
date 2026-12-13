import { createRng } from './rng';
import { WORLD_SIZE } from './constants';

export type Obstacle =
  | { kind: 'box'; x: number; z: number; yaw: number; hx: number; hy: number; hz: number }
  | { kind: 'rock'; x: number; z: number; radius: number; hy: number };

export interface MapDef {
  seed: number;
  size: number;
  obstacles: Obstacle[];
}

/**
 * Generate the map from a seed. Server and clients call this with the same seed and
 * get identical results, so only the seed needs to go over the network.
 * The ground is flat for now. A heightmap comes next.
 */
export function generateMap(seed: number): MapDef {
  const rng = createRng(seed);
  const half = WORLD_SIZE / 2;
  const obstacles: Obstacle[] = [];
  const spawnClearRadius = 25;

  // Perimeter walls keep tanks inside the play area.
  const wallH = 3, wallT = 1;
  obstacles.push(
    { kind: 'box', x: 0, z: half, yaw: 0, hx: half, hy: wallH, hz: wallT },
    { kind: 'box', x: 0, z: -half, yaw: 0, hx: half, hy: wallH, hz: wallT },
    { kind: 'box', x: half, z: 0, yaw: 0, hx: wallT, hy: wallH, hz: half },
    { kind: 'box', x: -half, z: 0, yaw: 0, hx: wallT, hy: wallH, hz: half },
  );

  const pick = () => {
    for (;;) {
      const x = rng.range(-half + 10, half - 10);
      const z = rng.range(-half + 10, half - 10);
      if (x * x + z * z > spawnClearRadius * spawnClearRadius) return { x, z };
    }
  };

  // Buildings and walls.
  for (let i = 0; i < 40; i++) {
    const { x, z } = pick();
    const long = rng.next() < 0.4;
    obstacles.push({
      kind: 'box', x, z,
      yaw: rng.range(0, Math.PI),
      hx: long ? rng.range(6, 14) : rng.range(2, 6),
      hy: rng.range(1.5, 6),
      hz: long ? rng.range(0.5, 1) : rng.range(2, 6),
    });
  }

  // Rocks.
  for (let i = 0; i < 60; i++) {
    const { x, z } = pick();
    obstacles.push({ kind: 'rock', x, z, radius: rng.range(1, 4), hy: rng.range(0.8, 3) });
  }

  return { seed, size: WORLD_SIZE, obstacles };
}

/**
 * Ground height at a world position. The ground is flat for now. When the heightmap lands, this
 * becomes a bilinear lookup. Tanks follow this height directly instead of resting on a collider.
 */
export function groundHeightAt(_map: MapDef, _x: number, _z: number): number {
  return 0;
}
