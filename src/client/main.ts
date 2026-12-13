import { DT } from '../sim/constants';
import { lerpAngle } from '../sim/math';
import { MATERIAL_PROPS, materialAt } from '../sim/materials';
import type { TankState } from '../sim/tank';
import { Sim, type SimSnapshot } from '../sim/world';
import { PlayerInput } from './input';
import { GameRenderer } from './renderer';

const SEED = 1234;

async function main() {
  const hud = document.getElementById('hud')!;
  const sim = await Sim.create(SEED);

  const player = sim.spawnTank(0, 0, 0);
  // A few idle tanks to drive around (and later shoot at).
  sim.spawnTank(12, 18, Math.PI * 0.8);
  sim.spawnTank(-15, 10, -Math.PI * 0.3);

  const renderer = new GameRenderer(document.getElementById('app')!, sim.map);
  const input = new PlayerInput(renderer.canvas);

  // Fixed-timestep loop: the sim advances in DT steps, and rendering interpolates between the last two snapshots.
  let prev: SimSnapshot = sim.snapshot();
  let curr: SimSnapshot = prev;
  let acc = 0;
  let last = performance.now();
  let fpsFrames = 0, fpsTime = 0, fps = 0;

  const frame = (now: number) => {
    const frameDt = Math.min((now - last) / 1000, 0.25);
    last = now;
    acc += frameDt;

    const playerTank = sim.tanks.get(player.id)!;
    input.update(playerTank.yaw);

    while (acc >= DT) {
      prev = curr;
      sim.step(new Map([[player.id, input.sample()]]));
      curr = sim.snapshot();
      acc -= DT;
    }

    const alpha = acc / DT;
    const tanks = interpolate(prev, curr, alpha);
    renderer.render(tanks, player.id, input.camYaw, input.camPitch);

    fpsFrames++;
    fpsTime += frameDt;
    if (fpsTime >= 0.5) { fps = Math.round(fpsFrames / fpsTime); fpsFrames = 0; fpsTime = 0; }
    const me = tanks.find((t) => t.id === player.id)!;
    const surface = MATERIAL_PROPS[materialAt(sim.map.terrain, me.x, me.z)].name;
    hud.textContent =
      `speed ${(me.speed * 3.6).toFixed(0).padStart(3)} km/h   ${surface.padEnd(13)}   pos ${me.x.toFixed(0)}, ${me.z.toFixed(0)}   ${fps} fps   tick ${curr.tick}\n` +
      (input.pointerLocked
        ? 'WASD / arrows: drive   mouse: aim turret   C: recenter camera   Esc: release mouse'
        : 'Click to capture the mouse   WASD / arrows: drive');

    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function interpolate(a: SimSnapshot, b: SimSnapshot, t: number): TankState[] {
  const before = new Map(a.tanks.map((s) => [s.id, s]));
  return b.tanks.map((s) => {
    const p = before.get(s.id);
    if (!p) return s;
    return {
      id: s.id,
      x: p.x + (s.x - p.x) * t,
      y: p.y + (s.y - p.y) * t,
      z: p.z + (s.z - p.z) * t,
      yaw: lerpAngle(p.yaw, s.yaw, t),
      pitch: p.pitch + (s.pitch - p.pitch) * t,
      roll: p.roll + (s.roll - p.roll) * t,
      turretYaw: lerpAngle(p.turretYaw, s.turretYaw, t),
      speed: p.speed + (s.speed - p.speed) * t,
    };
  });
}

main().catch((err) => {
  console.error(err);
  document.getElementById('hud')!.textContent = `Failed to start: ${err}`;
});
