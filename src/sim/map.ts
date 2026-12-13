import { createRng } from './rng';
import { WORLD_SIZE } from './constants';
import { generateTerrain, gradientAt, heightAt, type Terrain } from './terrain';
import { Material, materialAt, paintMaterials, type Polyline } from './materials';

/** Obstacles are positioned by their centre (x, y, z). Bases are sunk into the terrain so no gaps show. */
export type Obstacle =
  | { kind: 'box'; x: number; y: number; z: number; yaw: number; hx: number; hy: number; hz: number }
  | { kind: 'rock'; x: number; y: number; z: number; radius: number; hy: number };

export interface MapDef {
  seed: number;
  size: number;
  terrain: Terrain;
  /** Road centrelines. The road surface itself is in terrain.materials. */
  roads: Polyline[];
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
  const roads = paintMaterials(terrain, seed);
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

  /** Min and max ground height over footprint points given as offsets from (x, z), and the materials there. */
  const footprint = (x: number, z: number, pts: [number, number][]) => {
    let lo = Infinity, hi = -Infinity, road = false, water = false;
    for (const [dx, dz] of pts) {
      const h = heightAt(terrain, x + dx, z + dz);
      lo = Math.min(lo, h);
      hi = Math.max(hi, h);
      const mat = materialAt(terrain, x + dx, z + dz);
      road ||= mat === Material.Road;
      water ||= mat === Material.Water;
    }
    return { lo, hi, road, water };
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
    // Footprint sample grid (at most 2.5 m apart, narrower than a road), rotated by yaw
    // using the same rotation as a Y-axis quaternion.
    const pts: [number, number][] = [];
    const nu = Math.ceil((2 * hx) / 2.5), nv = Math.ceil((2 * hz) / 2.5);
    for (let iu = 0; iu <= nu; iu++) {
      for (let iv = 0; iv <= nv; iv++) {
        const ax = -hx + (2 * hx * iu) / nu, az = -hz + (2 * hz * iv) / nv;
        pts.push([ax * c + az * s, -ax * s + az * c]);
      }
    }
    const { lo, hi, road, water } = footprint(x, z, pts);
    if (hi - lo > MAX_FOOTPRINT_DROP || road || water) continue;
    const base = lo - SINK, top = hi + height;
    obstacles.push({ kind: 'box', x, y: (base + top) / 2, z, yaw, hx, hy: (top - base) / 2, hz });
    placed++;
  }

  // Rocks.
  for (let placed = 0, tries = 0; placed < 60 && tries < 600; tries++) {
    const { x, z } = pickXZ();
    const radius = rng.range(1, 4);
    const height = rng.range(0.8, 3);
    const { lo, hi, road } = footprint(x, z, [[0, 0], [radius, 0], [-radius, 0], [0, radius], [0, -radius]]);
    if (hi - lo > MAX_FOOTPRINT_DROP || road) continue;
    const base = lo - SINK, top = hi + height;
    obstacles.push({ kind: 'rock', x, y: (base + top) / 2, z, radius, hy: (top - base) / 2 });
    placed++;
  }

  return { seed, size: WORLD_SIZE, terrain, roads, obstacles };
}

/** Ground height at a world position. Tanks follow this height directly instead of resting on a collider. */
export function groundHeightAt(map: MapDef, x: number, z: number): number {
  return heightAt(map.terrain, x, z);
}

/**
 * The nearest spot to (x, z) that is clear of obstacles, dry and gentle enough to spawn a tank on.
 * It searches outward in rings of increasing radius and returns (x, z) unchanged if no spot is found.
 */
export function findSpawnSpot(map: MapDef, x: number, z: number, clearance = 5): { x: number; z: number } {
  const t = map.terrain;
  const ok = (px: number, pz: number) => {
    if (Math.abs(px) > map.size / 2 - 15 || Math.abs(pz) > map.size / 2 - 15) return false;
    if (materialAt(t, px, pz) === Material.Water) return false;
    const g = gradientAt(t, px, pz);
    if (g.x * g.x + g.z * g.z > 0.25 * 0.25) return false;
    return map.obstacles.every((o) => {
      const r = o.kind === 'rock' ? o.radius : Math.sqrt(o.hx * o.hx + o.hz * o.hz);
      // The perimeter walls are handled by the bounds check above.
      if (o.kind === 'box' && Math.max(o.hx, o.hz) >= map.size / 4) return true;
      const dx = o.x - px, dz = o.z - pz;
      return dx * dx + dz * dz > (r + clearance) * (r + clearance);
    });
  };
  for (let radius = 0; radius <= 60; radius += 3) {
    const steps = Math.max(1, Math.round((2 * Math.PI * radius) / 3));
    for (let k = 0; k < steps; k++) {
      // Only setup code uses trig here. Spawn spots are chosen once, on the server, and sent as positions.
      const a = (k / steps) * 2 * Math.PI;
      const px = x + Math.cos(a) * radius, pz = z + Math.sin(a) * radius;
      if (ok(px, pz)) return { x: px, z: pz };
    }
  }
  return { x, z };
}
