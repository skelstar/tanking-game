/**
 * Terrain surface materials ("slow zones"). Each heightmap sample carries a material, which sets the
 * tank's speed multiplier and traction while it is over that sample.
 *
 * Generation follows the same determinism rule as terrain.ts: integer hashing, basic arithmetic and
 * sqrt only (sqrt is correctly rounded in IEEE 754).
 */
import { createRng } from './rng';
import { gradientAt, heightAt, nearestSample, valueNoise, type Terrain } from './terrain';

export const Material = { Grass: 0, Road: 1, Mud: 2, Sand: 3, Water: 4 } as const;
export type Material = (typeof Material)[keyof typeof Material];

export interface MaterialProps {
  name: string;
  /** Multiplier on the tank's max speed. */
  speed: number;
  /** Multiplier on acceleration and braking. It also reduces turn rate (see Tank.step). */
  traction: number;
}

export const MATERIAL_PROPS: Record<Material, MaterialProps> = {
  [Material.Grass]: { name: 'grass', speed: 1.0, traction: 1.0 },
  [Material.Road]: { name: 'road', speed: 1.15, traction: 1.1 },
  [Material.Mud]: { name: 'mud', speed: 0.45, traction: 0.4 },
  [Material.Sand]: { name: 'sand', speed: 0.7, traction: 0.7 },
  [Material.Water]: { name: 'shallow water', speed: 0.4, traction: 0.6 },
};

export function materialAt(t: Terrain, x: number, z: number): Material {
  return t.materials[nearestSample(t, x, z)] as Material;
}

// Generation tuning.
const ROAD_COUNT = 4;
const ROAD_HALF_WIDTH = 3; // metres
const ROAD_STEP = 4; // metres per polyline segment
const BEACH_HEIGHT = 0.6; // sand from the waterline up to this height above it
const MUD_WAVELENGTH = 45;
const MUD_THRESHOLD = 0.68; // higher means fewer mud patches
const MUD_MAX_ABOVE_WATER = 5; // mud only collects in low ground
const SAND_WAVELENGTH = 60;
const SAND_THRESHOLD = 0.85;
const PATCH_MAX_SLOPE = 0.3; // no mud or sand patches on steep ground
/** No mud or sand patches within this radius of the origin, so players start on firm ground. */
const SPAWN_FIRM_RADIUS = 40;

export type Polyline = { x: number; z: number }[];

/**
 * Fill t.materials from the seed and return the road centrelines.
 * Priority when rules overlap: water > road > beach sand > mud > sand patch > grass.
 */
export function paintMaterials(t: Terrain, seed: number): Polyline[] {
  const n = t.cells + 1;
  const half = t.size / 2;
  const m = t.materials;
  const w = t.waterLevel;

  // Base layers: grass, sand patches, mud, beaches.
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) {
      const i = iz * n + ix;
      const x = ix * t.cell - half, z = iz * t.cell - half, h = t.heights[i];
      const g = gradientAt(t, x, z);
      // "Patchable": gentle ground outside the spawn area.
      const gentle = Math.sqrt(g.x * g.x + g.z * g.z) < PATCH_MAX_SLOPE && x * x + z * z > SPAWN_FIRM_RADIUS * SPAWN_FIRM_RADIUS;
      let mat: Material = Material.Grass;
      if (gentle && valueNoise(seed ^ 0x51ed27, x / SAND_WAVELENGTH, z / SAND_WAVELENGTH) > SAND_THRESHOLD) mat = Material.Sand;
      if (gentle && h < w + MUD_MAX_ABOVE_WATER && valueNoise(seed ^ 0x3c6ef3, x / MUD_WAVELENGTH, z / MUD_WAVELENGTH) > MUD_THRESHOLD) mat = Material.Mud;
      if (h < w + BEACH_HEIGHT) mat = Material.Sand;
      m[i] = mat;
    }
  }

  // Roads, rasterised over the base layers.
  const roads = generateRoads(t, seed);
  for (const road of roads) {
    for (let k = 1; k < road.length; k++) stampSegment(t, road[k - 1], road[k]);
  }

  // Water goes on top: roads become fords.
  for (let i = 0; i < m.length; i++) if (t.heights[i] < w) m[i] = Material.Water;

  return roads;
}

/**
 * Roads wander out from the spawn area to the edge of the map. At each step a road picks whichever of
 * left, straight or right climbs least, so roads tend to follow the contours of the land.
 */
function generateRoads(t: Terrain, seed: number): Polyline[] {
  const rng = createRng(seed ^ 0x2545f491);
  const limit = t.size / 2 - 12;
  const roads: Polyline[] = [];
  for (let r = 0; r < ROAD_COUNT; r++) {
    // Spread the starting directions around the compass: one random-ish direction per quadrant.
    const qx = r & 1 ? 1 : -1, qz = r & 2 ? 1 : -1;
    let dx = qx * rng.range(0.2, 1), dz = qz * rng.range(0.2, 1);
    let len = Math.sqrt(dx * dx + dz * dz);
    dx /= len; dz /= len;
    let x = dx * 8, z = dz * 8;
    const road: Polyline = [{ x, z }];
    for (let step = 0; step < 200 && Math.abs(x) < limit && Math.abs(z) < limit; step++) {
      const h0 = heightAt(t, x, z);
      let best = { dx, dz, cost: Infinity };
      for (const bend of [-0.35, 0, 0.35]) {
        // Bend by adding a perpendicular component, then renormalise. This avoids sin and cos.
        let cx = dx - dz * bend, cz = dz + dx * bend;
        len = Math.sqrt(cx * cx + cz * cz);
        cx /= len; cz /= len;
        const climb = Math.abs(heightAt(t, x + cx * ROAD_STEP, z + cz * ROAD_STEP) - h0);
        // Prefer heading away from spawn (so roads reach the edge rather than looping), going straight,
        // and a little random wander.
        const r0 = Math.sqrt(x * x + z * z) || 1;
        const inward = 1 - (cx * x + cz * z) / r0;
        const cost = climb + inward * 0.8 + Math.abs(bend) * 0.4 + rng.next() * 0.3;
        if (cost < best.cost) best = { dx: cx, dz: cz, cost };
      }
      dx = best.dx; dz = best.dz;
      x += dx * ROAD_STEP; z += dz * ROAD_STEP;
      road.push({ x, z });
    }
    roads.push(road);
  }
  return roads;
}

/** Mark every sample within ROAD_HALF_WIDTH of segment a-b as road. */
function stampSegment(t: Terrain, a: { x: number; z: number }, b: { x: number; z: number }): void {
  const n = t.cells + 1;
  const half = t.size / 2;
  const r = ROAD_HALF_WIDTH;
  const toGrid = (v: number) => Math.max(0, Math.min(t.cells, Math.round((v + half) / t.cell)));
  const ix0 = toGrid(Math.min(a.x, b.x) - r), ix1 = toGrid(Math.max(a.x, b.x) + r);
  const iz0 = toGrid(Math.min(a.z, b.z) - r), iz1 = toGrid(Math.max(a.z, b.z) + r);
  const abx = b.x - a.x, abz = b.z - a.z;
  const ab2 = abx * abx + abz * abz || 1;
  for (let iz = iz0; iz <= iz1; iz++) {
    for (let ix = ix0; ix <= ix1; ix++) {
      const x = ix * t.cell - half, z = iz * t.cell - half;
      const u = Math.max(0, Math.min(1, ((x - a.x) * abx + (z - a.z) * abz) / ab2));
      const px = a.x + abx * u - x, pz = a.z + abz * u - z;
      if (px * px + pz * pz <= r * r) t.materials[iz * n + ix] = Material.Road;
    }
  }
}
