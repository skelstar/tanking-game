/**
 * Heightmap terrain generated from a seed.
 *
 * Generation uses only integer hashing, +, *, floor and division: no Math.sin/exp/pow, because
 * transcendental functions can differ between JS engines. A browser client and the Node server
 * therefore build bit-identical heights from the same seed.
 */

/** Grid cells per side. The heights grid has (TERRAIN_CELLS + 1)² samples. */
export const TERRAIN_CELLS = 256;

export interface Terrain {
  /** Cells per side. */
  cells: number;
  /** World size in metres. The terrain spans [-size/2, size/2] on X and Z. */
  size: number;
  /** Cell size in metres. */
  cell: number;
  /** Row-major heights: index = iz * (cells + 1) + ix, at world (ix*cell - size/2, iz*cell - size/2). */
  heights: Float32Array;
  /** Surface material per sample, in the same layout as heights. See materials.ts. */
  materials: Uint8Array;
  /** Height of the lake surface. Ground below it is shallow water. */
  waterLevel: number;
}

// Terrain shape tuning.
const BASE_WAVELENGTH = 110; // metres, largest hill feature
const BASE_AMPLITUDE = 13; // metres
const OCTAVES = 5;
const HILLINESS_WAVELENGTH = 260; // a slow mask that mixes flat plains with hilly areas
const SPAWN_FLAT_RADIUS = 30; // fully flat within this radius of the origin
const SPAWN_BLEND_RADIUS = 55; // blends back to natural terrain by this radius
const EDGE_TAPER = 30; // metres from the edge over which the terrain flattens to height 0
const SPAWN_MIN_PERCENTILE = 0.3;
const WATER_FRACTION = 0.08; // about this share of the map ends up under water
/** Lake beds are raised so water is never deeper than this. All water can be waded through. */
export const WATER_DEPTH = 0.7;

export function generateTerrain(seed: number, size: number, cells = TERRAIN_CELLS): Terrain {
  const n = cells + 1;
  const cell = size / cells;
  const half = size / 2;
  const heights = new Float32Array(n * n);
  const s = seed | 0;

  // Pass 1: raw fractal heights.
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) heights[iz * n + ix] = rawHeight(s, ix * cell - half, iz * cell - half);
  }

  // The spawn plateau sits at its natural height, but never below SPAWN_MIN_PERCENTILE of the map,
  // so spawn is never at the bottom of a valley that should be a lake.
  // Typed-array sort is numeric and deterministic, so percentiles match on every machine.
  const spawnHeight = Math.max(rawHeight(s, 0, 0), percentile(heights, SPAWN_MIN_PERCENTILE));

  // Pass 2: flatten the spawn area and taper the edges.
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) {
      const x = ix * cell - half;
      const z = iz * cell - half;
      let h = heights[iz * n + ix];

      const d = Math.sqrt(x * x + z * z);
      const spawnT = smoothstep((d - SPAWN_FLAT_RADIUS) / (SPAWN_BLEND_RADIUS - SPAWN_FLAT_RADIUS));
      h = spawnHeight + (h - spawnHeight) * spawnT;

      // Taper to 0 at the edges so the perimeter walls sit on level ground.
      const edge = Math.min(half - Math.abs(x), half - Math.abs(z));
      h *= smoothstep(edge / EDGE_TAPER);

      heights[iz * n + ix] = h;
    }
  }

  // Lakes: the lowest WATER_FRACTION of the map, kept below spawn and the walls (height 0).
  const waterLevel = Math.min(percentile(heights, WATER_FRACTION), spawnHeight - 2, -1.5);
  const bed = waterLevel - WATER_DEPTH;
  for (let i = 0; i < heights.length; i++) if (heights[i] < bed) heights[i] = bed;

  return { cells, size, cell, heights, materials: new Uint8Array(n * n), waterLevel };
}

function percentile(values: Float32Array, fraction: number): number {
  const sorted = Float32Array.from(values).sort();
  return sorted[Math.floor((sorted.length - 1) * fraction)];
}

/** Index of the sample nearest to a world position (clamped to the terrain). */
export function nearestSample(t: Terrain, x: number, z: number): number {
  const ix = Math.round(clampGrid((x + t.size / 2) / t.cell, t.cells));
  const iz = Math.round(clampGrid((z + t.size / 2) / t.cell, t.cells));
  return iz * (t.cells + 1) + ix;
}

/** Ground height at a world position, bilinearly interpolated. Clamps outside the terrain. */
export function heightAt(t: Terrain, x: number, z: number): number {
  const n = t.cells + 1;
  const fx = clampGrid((x + t.size / 2) / t.cell, t.cells);
  const fz = clampGrid((z + t.size / 2) / t.cell, t.cells);
  const ix = Math.min(Math.floor(fx), t.cells - 1);
  const iz = Math.min(Math.floor(fz), t.cells - 1);
  const tx = fx - ix, tz = fz - iz;
  const i = iz * n + ix;
  const h00 = t.heights[i], h10 = t.heights[i + 1];
  const h01 = t.heights[i + n], h11 = t.heights[i + n + 1];
  const a = h00 + (h10 - h00) * tx;
  const b = h01 + (h11 - h01) * tx;
  return a + (b - a) * tz;
}

/** Height gradient (dh/dx, dh/dz) at a world position. Its length is tan(slope angle). */
export function gradientAt(t: Terrain, x: number, z: number): { x: number; z: number } {
  const e = t.cell * 0.5;
  return {
    x: (heightAt(t, x + e, z) - heightAt(t, x - e, z)) / (2 * e),
    z: (heightAt(t, x, z + e) - heightAt(t, x, z - e)) / (2 * e),
  };
}

/** Unmodified fractal (fBm) height before spawn flattening and edge taper. */
function rawHeight(seed: number, x: number, z: number): number {
  const hilliness = 0.25 + 1.1 * valueNoise(seed ^ 0x5bd1e995, x / HILLINESS_WAVELENGTH, z / HILLINESS_WAVELENGTH);
  let h = 0;
  let amp = BASE_AMPLITUDE;
  let wl = BASE_WAVELENGTH;
  for (let o = 0; o < OCTAVES; o++) {
    h += amp * (valueNoise(seed + o * 1013, x / wl, z / wl) * 2 - 1);
    amp *= 0.5;
    wl *= 0.5;
  }
  return h * hilliness;
}

/** 2D value noise in [0, 1] with smooth interpolation. Coordinates are in lattice units. */
export function valueNoise(seed: number, x: number, z: number): number {
  const x0 = Math.floor(x), z0 = Math.floor(z);
  const tx = smooth(x - x0), tz = smooth(z - z0);
  const v00 = hash2(seed, x0, z0), v10 = hash2(seed, x0 + 1, z0);
  const v01 = hash2(seed, x0, z0 + 1), v11 = hash2(seed, x0 + 1, z0 + 1);
  const a = v00 + (v10 - v00) * tx;
  const b = v01 + (v11 - v01) * tx;
  return a + (b - a) * tz;
}

/** Deterministic integer hash of a lattice point to [0, 1). */
function hash2(seed: number, x: number, z: number): number {
  let h = (seed ^ Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(z | 0, 0x165667b1)) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Quintic fade curve, continuous in the first and second derivatives. */
function smooth(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function smoothstep(t: number): number {
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
}

function clampGrid(v: number, max: number): number {
  return v < 0 ? 0 : v > max ? max : v;
}
