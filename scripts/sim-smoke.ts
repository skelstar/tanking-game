/**
 * Headless sanity check for the simulation. It runs in Node with no DOM.
 *  - The tank moves when given throttle and stays on the ground.
 *  - No NaNs.
 *  - Determinism: two runs with the same seed and inputs give identical snapshots.
 *  - Perimeter walls hold the tank in.
 */
import { Sim } from '../src/sim/world';
import { TICK_RATE, WORLD_SIZE } from '../src/sim/constants';
import type { TankInput } from '../src/sim/input';

const SEED = 1234;

function scriptedInput(tick: number): TankInput {
  const t = tick / TICK_RATE;
  return {
    throttle: t < 4 ? 1 : t < 6 ? -1 : 0.6,
    steer: t > 2 && t < 3 ? 1 : t > 7 ? -0.5 : 0,
    aimYaw: Math.sin(t) * 2,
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

assert(Object.values(t).every(Number.isFinite), 'no NaN/Infinity in tank state');
assert(Math.hypot(t.x, t.z) > 20, 'tank moved a meaningful distance');
assert(Math.abs(t.y - 0.65) < 0.2, `tank stays on the ground (y=${t.y.toFixed(3)})`);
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
  // Circle: the radius at full speed is about 13 m. This spawn point (found by tracing) centres the circle near the origin.
  { name: 'circling', x: -6.5, z: 10, ticks: TICK_RATE * 10, steer: () => 1 },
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
  assert(worstDrop < 0.01, `${run.name}: no speed stalls at full throttle (worst drop ${worstDrop.toFixed(3)} m/s)`);
  sim.dispose();
}

console.log('\nsim smoke test passed');
