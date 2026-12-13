import { DT } from '../sim/constants';
import { lerpAngle } from '../sim/math';
import { MATERIAL_PROPS, materialAt } from '../sim/materials';
import { findSpawnSpot } from '../sim/map';
import { solveLowArc } from '../sim/ballistics';
import type { TankState } from '../sim/tank';
import { Sim, type ShellState, type SimEvent, type SimSnapshot } from '../sim/world';
import { PlayerInput } from './input';
import { GameRenderer } from './renderer';

const SEED = 1234;
/** How far the aim and barrel rays reach. Beyond this (open sky) they use the farthest point. */
const AIM_RANGE = 600;
/**
 * Fixed holdover marks under the barrel ring, like stadia lines in a scope. The lowest mark sits at the elevation
 * a shell needs to reach HOLDOVER_MAX_RANGE on level ground, and the rest are evenly spaced between it and the ring.
 * The hold angle is close to proportional to range, so with 4 marks they stand for about 37, 75, 112 and 150 m.
 * They're fixed relative to the ring, so hills change the hold.
 */
const HOLDOVER_MAX_RANGE = 150;
const HOLDOVER_MARKS = 4;

/** Skip this much of the aim ray, measured from the camera (which orbits 14 m from the tank). */
const CAM_RAY_SKIP = 11;

/** Dummy targets: rough positions. Each is moved to the nearest clear, dry, gentle spot. */
const TARGET_SPOTS: [number, number][] = [
  [12, 22], [-18, 14], [45, 35], [-60, -25], [25, -70], [-35, 85], [95, 5], [-110, 60], [70, 120], [140, -90],
];

async function main() {
  const hud = document.getElementById('hud')!;
  const gunsight = document.getElementById('gunsight')!;
  const barrelRing = document.getElementById('crosshair')!;
  const holdover = document.getElementById('holdover')!;
  const holdoverMarks = Array.from({ length: HOLDOVER_MARKS }, () => holdover.appendChild(document.createElement('div')));
  // The impact marker is a training aid: hidden by default, toggled with G.
  let showImpact = false;
  window.addEventListener('keydown', (e) => {
    if (e.code === 'KeyG') showImpact = !showImpact;
  });
  const sim = await Sim.create(SEED);

  const player = sim.spawnTank(0, 0, 0);
  const lowestHold = solveLowArc(HOLDOVER_MAX_RANGE, 0, player.spec.muzzleSpeed) ?? 0;
  const holdoverAngles = holdoverMarks.map((_, i) => (lowestHold * (i + 1)) / HOLDOVER_MARKS);
  for (const [x, z] of TARGET_SPOTS) {
    const spot = findSpawnSpot(sim.map, x, z);
    // Face roughly toward spawn, so targets show their sides and fronts.
    sim.spawnTank(spot.x, spot.z, Math.atan2(-spot.x, -spot.z) + 0.6);
  }

  const renderer = new GameRenderer(document.getElementById('app')!, sim.map);
  const input = new PlayerInput(renderer.canvas);

  // Fixed-timestep loop: the sim advances in DT steps, and rendering interpolates between the last two snapshots.
  let prev: SimSnapshot = sim.snapshot();
  let curr: SimSnapshot = prev;
  let acc = 0;
  let last = performance.now();
  let fpsFrames = 0, fpsTime = 0, fps = 0;
  let kills = 0;

  const frame = (now: number) => {
    const frameDt = Math.min((now - last) / 1000, 0.25);
    last = now;
    acc += frameDt;

    const playerTank = sim.tanks.get(player.id)!;
    input.update(playerTank.yaw);
    const aim = solveAim(sim, renderer, player.id);

    const events: SimEvent[] = [];
    while (acc >= DT) {
      prev = curr;
      sim.step(new Map([[player.id, input.sample(aim.yaw, aim.pitch)]]));
      curr = sim.snapshot();
      events.push(...curr.events);
      acc -= DT;
    }
    kills += events.filter((e) => e.type === 'destroyed' && e.byTankId === player.id).length;
    renderer.handleEvents(events);

    const alpha = acc / DT;
    const tanks = interpolateTanks(prev, curr, alpha);
    const shells = interpolateShells(prev, curr, alpha);
    renderer.render(tanks, shells, player.id, input.camYaw, input.camPitch, frameDt);

    // Barrel ring: where the barrel points in a straight line. It lags the centre dot while the turret turns,
    // and it stops at the gun's elevation limits.
    const barrelPoint = playerTank.alive ? barrelLineHit(sim, player.id) : null;
    const ringScreen = barrelPoint ? renderer.toScreen(barrelPoint) : null;
    barrelRing.style.display = holdover.style.display = ringScreen ? 'block' : 'none';
    if (ringScreen) {
      barrelRing.style.transform = holdover.style.transform = `translate(${ringScreen.x}px, ${ringScreen.y}px)`;
      // Convert each holdover angle to pixels below the ring for the current field of view and window height.
      const pxPerTan = window.innerHeight / 2 / Math.tan(((renderer.camera.fov / 2) * Math.PI) / 180);
      holdoverMarks.forEach((el, i) => (el.style.top = `${Math.tan(holdoverAngles[i]) * pxPerTan}px`));
    }

    // Gunsight: where a shell would actually land, after gravity drop.
    const impact = playerTank.alive && showImpact ? sim.predictImpact(player.id) : null;
    const screen = impact ? renderer.toScreen(impact.point) : null;
    gunsight.style.display = screen ? 'block' : 'none';
    if (screen) {
      gunsight.style.transform = `translate(${screen.x}px, ${screen.y}px) rotate(45deg)`; // a diamond, rotated about its centre
      gunsight.classList.toggle('on-target', impact!.tankId !== null);
    }

    fpsFrames++;
    fpsTime += frameDt;
    if (fpsTime >= 0.5) { fps = Math.round(fpsFrames / fpsTime); fpsFrames = 0; fpsTime = 0; }
    const me = tanks.find((t) => t.id === player.id)!;
    const surface = MATERIAL_PROPS[materialAt(sim.map.terrain, me.x, me.z)].name;
    const gun = !me.alive ? `DESTROYED: respawning in ${playerTank.respawnTimer.toFixed(0)} s`
      : me.reload > 0 ? `reloading ${me.reload.toFixed(1)} s` : 'READY';
    hud.textContent =
      `hp ${Math.ceil(me.hp).toString().padStart(3)}   gun ${gun.padEnd(16)}   kills ${kills}\n` +
      `speed ${(me.speed * 3.6).toFixed(0).padStart(3)} km/h   ${surface.padEnd(13)}   aim ${aim.range.toFixed(0)} m   ${fps} fps\n` +
      (input.pointerLocked
        ? 'WASD: drive   mouse: aim   click / Space: fire   C: recenter camera   G: impact marker   Esc: release mouse'
        : 'Click to capture the mouse');

    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

/**
 * Find what the centre of the screen is on, and point the barrel straight at it.
 * There is no correction for shell drop: at long range the player aims high.
 * Aiming from the gun pivot, rather than along the camera ray, corrects the parallax between camera and gun.
 */
function solveAim(sim: Sim, renderer: GameRenderer, playerId: number) {
  const cam = renderer.camera;
  const unit = cam.getWorldDirection(cam.position.clone());
  // Start the ray most of the way to the tank, so a wall or rock behind the tank (between it and the camera)
  // doesn't catch the aim and swing the turret round backwards.
  const start = cam.position.clone().addScaledVector(unit, CAM_RAY_SKIP);
  const dir = unit.multiplyScalar(AIM_RANGE);
  const origin = { x: start.x, y: start.y, z: start.z };
  const hit = sim.raycast(origin, { x: dir.x, y: dir.y, z: dir.z }, 1, playerId);
  const target = hit?.point ?? { x: origin.x + dir.x, y: origin.y + dir.y, z: origin.z + dir.z };

  const tank = sim.tanks.get(playerId)!;
  const { pivot } = tank.muzzle();
  const dx = target.x - pivot.x, dy = target.y - pivot.y, dz = target.z - pivot.z;
  const d = Math.hypot(dx, dz);
  // Straight line from the gun pivot. The gun clamps this to its elevation limits.
  return { yaw: Math.atan2(dx, dz), pitch: Math.atan2(dy, d), range: Math.hypot(d, dy) };
}

/** Where the barrel's straight line (ignoring gravity) meets the world, or a far point along it. */
function barrelLineHit(sim: Sim, playerId: number) {
  const { tip, dir } = sim.tanks.get(playerId)!.muzzle();
  const ray = { x: dir.x * AIM_RANGE, y: dir.y * AIM_RANGE, z: dir.z * AIM_RANGE };
  return sim.raycast(tip, ray, 1, playerId)?.point ?? { x: tip.x + ray.x, y: tip.y + ray.y, z: tip.z + ray.z };
}

function interpolateTanks(a: SimSnapshot, b: SimSnapshot, t: number): TankState[] {
  const before = new Map(a.tanks.map((s) => [s.id, s]));
  return b.tanks.map((s) => {
    const p = before.get(s.id);
    // Don't interpolate across a respawn: the tank teleports.
    if (!p || p.alive !== s.alive) return s;
    return {
      ...s,
      x: p.x + (s.x - p.x) * t,
      y: p.y + (s.y - p.y) * t,
      z: p.z + (s.z - p.z) * t,
      yaw: lerpAngle(p.yaw, s.yaw, t),
      pitch: p.pitch + (s.pitch - p.pitch) * t,
      roll: p.roll + (s.roll - p.roll) * t,
      turretYaw: lerpAngle(p.turretYaw, s.turretYaw, t),
      gunPitch: p.gunPitch + (s.gunPitch - p.gunPitch) * t,
      speed: p.speed + (s.speed - p.speed) * t,
    };
  });
}

function interpolateShells(a: SimSnapshot, b: SimSnapshot, t: number): ShellState[] {
  const before = new Map(a.shells.map((s) => [s.id, s]));
  return b.shells.map((s) => {
    const p = before.get(s.id);
    if (!p) return s;
    return { id: s.id, x: p.x + (s.x - p.x) * t, y: p.y + (s.y - p.y) * t, z: p.z + (s.z - p.z) * t };
  });
}

main().catch((err) => {
  console.error(err);
  document.getElementById('hud')!.textContent = `Failed to start: ${err}`;
});
