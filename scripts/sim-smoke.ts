/**
 * Headless sanity check for the simulation. It runs in Node with no DOM.
 *  - The tank moves when given throttle and stays on the ground.
 *  - No NaNs.
 *  - Determinism: two runs with the same seed and inputs give identical snapshots.
 *  - Perimeter walls hold the tank in.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { Sim } from '../src/sim/world';
import { gradientAt, heightAt } from '../src/sim/terrain';
import { MEDIUM_TANK, RESPAWN_DELAY } from '../src/sim/tank';
import { solveLowArc } from '../src/sim/ballistics';
import type { SimEvent } from '../src/sim/world';
import { Material, MATERIAL_PROPS, materialAt } from '../src/sim/materials';
import { PLAYER_SLOTS } from '../src/sim/scenario';
import { TICK_RATE, WORLD_SIZE } from '../src/sim/constants';
import type { TankInput } from '../src/sim/input';

const SEED = 1234;

function scriptedInput(tick: number): TankInput {
  const t = tick / TICK_RATE;
  return {
    throttle: t < 4 ? 1 : t < 6 ? -1 : 0.6,
    steer: t > 2 && t < 3 ? 1 : t > 7 ? -0.5 : 0,
    aimYaw: Math.sin(t) * 2,
    aimPitch: 0.05,
    fire: t > 1 && t < 9, // shells and explosions are part of the determinism check
  };
}

async function run(ticks: number) {
  const sim = await Sim.create(SEED);
  const tank = sim.spawnTank(0, 0, 0);
  const idle = sim.spawnTank(10, 0, Math.PI);
  for (let i = 0; i < ticks; i++) sim.step(new Map([[tank.id, scriptedInput(i)]]));
  const snap = sim.snapshot();
  sim.dispose();
  return { snap, tankId: tank.id, idleId: idle.id };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) { console.error('FAIL:', msg); process.exit(1); }
  console.log('ok  ', msg);
}

const ticks = TICK_RATE * 10;
const a = await run(ticks);
const b = await run(ticks);

const t = a.snap.tanks.find((s) => s.id === a.tankId)!;
const idle = a.snap.tanks.find((s) => s.id === a.idleId)!;
console.log('player tank after 10s:', t);

assert(Object.values(t).filter((v) => typeof v === 'number').every(Number.isFinite), 'no NaN/Infinity in tank state');
assert(Math.hypot(t.x, t.z) > 20, 'tank moved a meaningful distance');
{
  const g = heightAt((await Sim.create(SEED)).map.terrain, t.x, t.z);
  const above = t.y - g - MEDIUM_TANK.halfExtents.y;
  assert(above > 0 && above < 1.5, `tank follows the terrain (hull ${above.toFixed(2)} m above ground at h=${g.toFixed(1)})`);
}
assert(Math.abs(idle.x - 10) < 1e-3 && Math.abs(idle.z) < 1e-3, 'idle tank did not move');
assert(JSON.stringify(a.snap) === JSON.stringify(b.snap), 'two runs are bit-identical (deterministic)');

// Wall test: drive straight at the +Z perimeter wall for 40 s.
{
  const sim = await Sim.create(SEED);
  // Spawn near the wall in a corridor-ish spot; x chosen arbitrarily.
  const tank = sim.spawnTank(0, WORLD_SIZE / 2 - 30, 0);
  for (let i = 0; i < TICK_RATE * 40; i++) sim.step(new Map([[tank.id, { throttle: 1, steer: 0, aimYaw: 0 }]]));
  const s = tank.state();
  assert(s.z < WORLD_SIZE / 2, `perimeter wall stops the tank (z=${s.z.toFixed(2)})`);
  sim.dispose();
}

// Regression: steering at full throttle on open ground must not stall (the hull used to snag on the ground).
// Both runs stay inside the obstacle-free spawn circle (radius 25 m).
for (const run of [
  // Circle: the radius at full speed is about 11 m. This spawn point (found by tracing) centres the circle near the origin.
  { name: 'circling', x: -4.6, z: 4.9, ticks: TICK_RATE * 10, steer: () => 1 },
  // Zigzag: flip steering every 1/3 s while driving up the middle.
  { name: 'zigzag', x: 0, z: -20, ticks: TICK_RATE * 3, steer: (i: number) => (Math.floor(i / 20) % 2 ? 1 : -1) },
]) {
  const sim = await Sim.create(SEED);
  const tank = sim.spawnTank(run.x, run.z, 0);
  let prev = 0, worstDrop = 0, maxR = 0;
  for (let i = 0; i < run.ticks; i++) {
    sim.step(new Map([[tank.id, { throttle: 1, steer: run.steer(i), aimYaw: 0 }]]));
    const s = tank.state();
    worstDrop = Math.max(worstDrop, prev - s.speed);
    maxR = Math.max(maxR, Math.hypot(s.x, s.z));
    prev = s.speed;
  }
  assert(maxR < 25, `${run.name}: stayed in the clear spawn area (max r=${maxR.toFixed(1)})`);
  // Crossing from road to grass legitimately slows the tank by up to braking × DT per tick (about 0.23 m/s).
  // The old ground-snag stall dropped several m/s in a single tick.
  const maxBrakePerTick = MEDIUM_TANK.braking * 1.1 / TICK_RATE;
  assert(worstDrop <= maxBrakePerTick + 1e-6,
    `${run.name}: no speed stalls at full throttle (worst drop ${worstDrop.toFixed(3)} m/s/tick, braking limit ${maxBrakePerTick.toFixed(3)})`);
  sim.dispose();
}

// The Rapier heightfield collider (used later by shells and raycasts) must line up with heightAt().
{
  const sim = await Sim.create(SEED);
  let worst = 0, hits = 0;
  for (const [x, z] of [[37.3, -81.1], [-120.5, 66.2], [150.2, 149.9], [-10.2, 140.7], [88.8, 12.3], [-170.1, -60.6]]) {
    // Shoot rays down from high above, hitting only the terrain collider.
    const ray = new RAPIER.Ray({ x, y: 200, z }, { x: 0, y: -1, z: 0 });
    const hit = sim.world.castRay(ray, 500, true, undefined, undefined, undefined, undefined, (c) => c.shape.type === RAPIER.ShapeType.HeightField);
    if (!hit) continue;
    hits++;
    worst = Math.max(worst, Math.abs(200 - hit.timeOfImpact - heightAt(sim.map.terrain, x, z)));
  }
  assert(hits === 6, `all terrain raycasts hit (${hits}/6)`);
  assert(worst < 0.1, `heightfield collider matches heightAt() (worst ${worst.toFixed(3)} m)`);
  sim.dispose();
}

// Steep slopes: find terrain steeper than the tank can climb, and drive straight up at it.
{
  const sim = await Sim.create(SEED);
  const terrain = sim.map.terrain;
  const tanMax = Math.tan((MEDIUM_TANK.maxSlopeDeg * Math.PI) / 180);
  const slopeAt = (x: number, z: number) => { const g = gradientAt(terrain, x, z); return Math.hypot(g.x, g.z); };

  // The steepest sample point on a 2 m grid.
  let best = { x: 0, z: 0, s: 0 };
  for (let x = -170; x <= 170; x += 2) for (let z = -170; z <= 170; z += 2) {
    const sl = slopeAt(x, z);
    if (sl > best.s) best = { x, z, s: sl };
  }
  assert(best.s > tanMax, `map has unclimbable slopes (steepest ${(Math.atan(best.s) * 180 / Math.PI).toFixed(1)}°)`);

  // Walk downhill from it to gentle ground, then spawn there facing uphill.
  let x = best.x, z = best.z;
  for (let i = 0; i < 200 && slopeAt(x, z) > tanMax * 0.5; i++) {
    const g = gradientAt(terrain, x, z), l = Math.hypot(g.x, g.z);
    x -= g.x / l; z -= g.z / l;
  }
  const g = gradientAt(terrain, best.x, best.z);
  const tank = sim.spawnTank(x, z, Math.atan2(g.x, g.z));
  let worstSlope = 0;
  for (let i = 0; i < TICK_RATE * 8; i++) {
    sim.step(new Map([[tank.id, { throttle: 1, steer: 0, aimYaw: tank.yaw }]]));
    const s = tank.state();
    worstSlope = Math.max(worstSlope, slopeAt(s.x, s.z));
  }
  const s = tank.state();
  assert(Object.values(s).filter((v) => typeof v === 'number').every(Number.isFinite), 'slope test: no NaN');
  assert(worstSlope < tanMax * 1.15,
    `tank can't climb past the slope limit (steepest ground reached ${(Math.atan(worstSlope) * 180 / Math.PI).toFixed(1)}°, limit ${MEDIUM_TANK.maxSlopeDeg}°)`);
  sim.dispose();
}

// Surface materials: every type exists, obstacles stay off roads, and each surface sets the top speed.
{
  const sim = await Sim.create(SEED);
  const { terrain, obstacles } = sim.map;
  const counts = new Map<number, number>();
  for (const v of terrain.materials) counts.set(v, (counts.get(v) ?? 0) + 1);
  for (const mat of Object.values(Material)) {
    const pct = (100 * (counts.get(mat) ?? 0)) / terrain.materials.length;
    const [lo, hi] = mat === Material.Grass ? [50, 95] : [0.5, 20];
    assert(pct > lo && pct < hi, `${MATERIAL_PROPS[mat].name} covers a sane share of the map (${pct.toFixed(1)}%)`);
  }
  assert(obstacles.every((o) => materialAt(terrain, o.x, o.z) !== Material.Road), 'no obstacle stands on a road');
  const slotGround = PLAYER_SLOTS.map(([x, z]) => materialAt(terrain, x, z));
  assert(slotGround.every((m) => m === Material.Grass || m === Material.Road),
    `players spawn on firm ground (${slotGround.map((m) => MATERIAL_PROPS[m].name).join(', ')})`);

  // The perimeter walls are 400 m long. The search stays 20 m inside them, so leave them out of the clearance check.
  const interior = obstacles.filter((o) => o.kind === 'rock' || Math.max(o.hx, o.hz) < 100);
  /** A spot and heading with `len` metres of gentle, clear ground of one material straight ahead. */
  const findStretch = (mat: Material, len: number) => {
    for (let x = -180; x <= 180; x += 3) for (let z = -180; z <= 180; z += 3) {
      if (materialAt(terrain, x, z) !== mat) continue;
      for (let k = 0; k < 16; k++) {
        // 16 compass headings. Only setup code uses trig here; the sim itself is unaffected.
        const yaw = (k / 16) * 2 * Math.PI, fx = Math.sin(yaw), fz = Math.cos(yaw);
        let ok = true;
        for (let d = -4; d <= len && ok; d += 1) {
          const px = x + fx * d, pz = z + fz * d;
          const g = gradientAt(terrain, px, pz);
          ok = materialAt(terrain, px, pz) === mat && Math.hypot(g.x, g.z) < 0.08 &&
            interior.every((o) => Math.hypot(o.x - px, o.z - pz) > (o.kind === 'rock' ? o.radius : Math.hypot(o.hx, o.hz)) + 4);
        }
        if (ok) return { x, z, yaw };
      }
    }
    return null;
  };

  for (const mat of [Material.Road, Material.Grass, Material.Sand, Material.Mud, Material.Water]) {
    const props = MATERIAL_PROPS[mat];
    const expected = MEDIUM_TANK.maxForwardSpeed * props.speed;
    // Time to reach top speed at this surface's acceleration, plus 1 s of margin.
    const tAccel = expected / (MEDIUM_TANK.acceleration * props.traction);
    const secs = tAccel + 1;
    const len = expected * (secs - tAccel / 2) + 3; // distance covered: accelerating, then at top speed
    const spot = findStretch(mat, len);
    assert(spot, `${props.name}: found a ${len.toFixed(0)} m flat stretch to test on`);
    const tank = sim.spawnTank(spot.x, spot.z, spot.yaw);
    for (let i = 0; i < Math.ceil(secs * TICK_RATE); i++) sim.step(new Map([[tank.id, { throttle: 1, steer: 0, aimYaw: spot.yaw }]]));
    const v = tank.state().speed;
    assert(Math.abs(v - expected) < 0.05,
      `${props.name}: top speed ${(v * 3.6).toFixed(1)} km/h (expected ${(expected * 3.6).toFixed(1)})`);
  }
  sim.dispose();
}

// ---- Shooting ----

/** Step until an event of `type` appears (or `maxTicks` pass). Returns the event and the ticks taken. */
function stepUntil(sim: Sim, inputs: Map<number, object>, type: SimEvent['type'], maxTicks = TICK_RATE * 15) {
  for (let i = 1; i <= maxTicks; i++) {
    sim.step(inputs);
    const e = sim.snapshot().events.find((ev) => ev.type === type);
    if (e) return { event: e, ticks: i };
  }
  return null;
}

// The predicted impact point must match where the real shell lands, when nothing moves.
{
  const sim = await Sim.create(SEED);
  const tank = sim.spawnTank(0, 0, 0);
  const aim = { throttle: 0, steer: 0, aimYaw: 0.3, aimPitch: 0.04 };
  for (let i = 0; i < TICK_RATE; i++) sim.step(new Map([[tank.id, { ...aim, fire: false }]])); // let the gun settle
  const predicted = sim.predictImpact(tank.id);
  assert(predicted, 'predictImpact finds a landing point');
  const r = stepUntil(sim, new Map([[tank.id, { ...aim, fire: true }]]), 'explode');
  assert(r && r.event.type === 'explode', 'the shell explodes');
  const e = r.event as Extract<SimEvent, { type: 'explode' }>;
  const err = Math.hypot(e.x - predicted.point.x, e.y - predicted.point.y, e.z - predicted.point.z);
  const range = Math.hypot(e.x, e.z);
  assert(err < 1e-6, `prediction matches the real impact (error ${err.toExponential(1)} m at ${range.toFixed(0)} m range, ${r.ticks} ticks of flight)`);
  sim.dispose();
}

// Hits, damage, destruction and respawn.
{
  const sim = await Sim.create(SEED);
  const shooter = sim.spawnTank(-12, 0, Math.PI / 2); // faces +X
  const target = sim.spawnTank(12, 0, 0); // side-on to the shooter
  // Aim with the same ballistic solve the client uses: from the gun pivot to the target's centre.
  const { pivot } = shooter.muzzle();
  const tc = target.body.translation();
  const pitch = solveLowArc(Math.hypot(tc.x - pivot.x, tc.z - pivot.z), tc.y - pivot.y, MEDIUM_TANK.muzzleSpeed)!;
  const aim = { throttle: 0, steer: 0, aimYaw: Math.PI / 2, aimPitch: pitch };
  for (let i = 0; i < TICK_RATE; i++) sim.step(new Map([[shooter.id, { ...aim, fire: false }]]));

  const firing = new Map([[shooter.id, { ...aim, fire: true }]]);
  const hit1 = stepUntil(sim, firing, 'explode');
  const e1 = hit1?.event as Extract<SimEvent, { type: 'explode' }> | undefined;
  assert(e1?.directHitTankId === target.id, 'first shell is a direct hit on the target');
  const hp1 = target.hp;
  assert(hp1 < 100 - MEDIUM_TANK.directDamage && hp1 > 100 - MEDIUM_TANK.directDamage - MEDIUM_TANK.splashDamage,
    `direct hit does direct + splash damage (hp now ${hp1.toFixed(1)})`);
  assert(shooter.hp === 100, 'shooter is outside its own splash radius');

  let hits = 1;
  let destroyed = false;
  for (let i = 0; i < TICK_RATE * 15 && !destroyed; i++) {
    sim.step(firing);
    const evs = sim.snapshot().events;
    hits += evs.filter((ev) => ev.type === 'explode' && ev.directHitTankId === target.id).length;
    destroyed = evs.some((ev) => ev.type === 'destroyed' && ev.tankId === target.id);
  }
  assert(destroyed && !target.alive && target.hp === 0 && hits === 3, `target destroyed by direct hit number ${hits} (expected 3)`);
  const wreckPos = target.state();
  sim.step(new Map([[target.id, { throttle: 1, steer: 1, aimYaw: 0, aimPitch: 0, fire: true }]]));
  const after = target.state();
  assert(after.x === wreckPos.x && after.z === wreckPos.z && sim.snapshot().events.every((ev) => ev.type !== 'fire' || ev.tankId !== target.id),
    'wrecks ignore input (no driving or firing)');

  // Stop shooting and wait for the respawn.
  const idle = new Map([[shooter.id, { ...aim, fire: false }]]);
  const resp = stepUntil(sim, idle, 'respawn', TICK_RATE * (RESPAWN_DELAY + 1));
  assert(resp && target.state().alive && target.state().hp === 100, `target respawns with full health ${RESPAWN_DELAY} s after destruction`);
  sim.dispose();
}

// Shells must not pass through walls: each tick's path is swept, not just the end points.
{
  const sim = await Sim.create(SEED);
  const half = WORLD_SIZE / 2;
  const tank = sim.spawnTank(3, half - 15, 0); // faces the +Z perimeter wall, whose inner face is at half - 1
  const aim = { throttle: 0, steer: 0, aimYaw: 0, aimPitch: 0 };
  for (let i = 0; i < 10; i++) sim.step(new Map([[tank.id, { ...aim, fire: false }]]));
  const r = stepUntil(sim, new Map([[tank.id, { ...aim, fire: true }]]), 'explode');
  const e = r?.event as Extract<SimEvent, { type: 'explode' }> | undefined;
  assert(e && Math.abs(e.z - (half - 1)) < 0.05, `shell bursts on the wall face (z=${e?.z.toFixed(3)}, wall at ${half - 1})`);
  assert(sim.shells.length === 0, 'no shell continues past the wall');
  sim.dispose();
}

// Reload: holding fire for 10 s fires once every reloadTime.
{
  const sim = await Sim.create(SEED);
  const tank = sim.spawnTank(0, 0, 0);
  let shots = 0;
  for (let i = 0; i < TICK_RATE * 10; i++) {
    sim.step(new Map([[tank.id, { throttle: 0, steer: 0, aimYaw: 0, aimPitch: 0.3, fire: true }]]));
    shots += sim.snapshot().events.filter((ev) => ev.type === 'fire').length;
  }
  const expected = Math.ceil(10 / MEDIUM_TANK.reloadTime);
  assert(shots === expected, `holding fire for 10 s fires ${shots} shells (expected ${expected})`);
  sim.dispose();
}

console.log('\nsim smoke test passed');
