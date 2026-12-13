import { MATERIAL_PROPS, materialAt } from '../sim/materials';
import { solveLowArc } from '../sim/ballistics';
import { MEDIUM_TANK } from '../sim/tank';
import type { Sim } from '../sim/world';
import { WS_PATH } from '../net/protocol';
import { PlayerInput } from './input';
import { GameRenderer } from './renderer';
import { LocalSession, NetSession, type Session } from './session';

/** Offline mode's map seed. Online, the server's welcome message sets the seed. */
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

/**
 * Pick the session from the URL. The deployed build (served by the game server) plays online by default.
 * The Vite dev server plays offline by default.
 *   ?offline                offline: the sim runs in the browser
 *   ?server                 online, via this page's own host at /ws (in dev, Vite forwards /ws to the server on 8080)
 *   ?server=host:port       online, at that host (ws://, or wss:// when the page is served over https)
 *   ?server=wss://host/ws   online, at that exact URL
 */
async function openSession(): Promise<Session> {
  const params = new URLSearchParams(location.search);
  const param = params.get('server');
  const online = params.has('offline') ? false : param !== null || import.meta.env.PROD;
  if (!online) return LocalSession.create(SEED);
  const scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const url = !param ? `${scheme}${location.host}${WS_PATH}` : /^wss?:\/\//.test(param) ? param : `${scheme}${param}${WS_PATH}`;
  return NetSession.connect(url);
}

async function main() {
  const hud = document.getElementById('hud')!;
  const gunsight = document.getElementById('gunsight')!;
  const barrelRing = document.getElementById('crosshair')!;
  const holdover = document.getElementById('holdover')!;
  const holdoverMarks = Array.from({ length: HOLDOVER_MARKS }, () => holdover.appendChild(document.createElement('div')));
  const lowestHold = solveLowArc(HOLDOVER_MAX_RANGE, 0, MEDIUM_TANK.muzzleSpeed) ?? 0;
  const holdoverAngles = holdoverMarks.map((_, i) => (lowestHold * (i + 1)) / HOLDOVER_MARKS);
  // The impact marker is a training aid: hidden by default, toggled with G.
  let showImpact = false;
  window.addEventListener('keydown', (e) => {
    if (e.code === 'KeyG') showImpact = !showImpact;
  });

  hud.textContent = 'Connecting…';
  const session = await openSession();
  const { playerId } = session;
  const renderer = new GameRenderer(document.getElementById('app')!, session.map);
  const input = new PlayerInput(renderer.canvas);

  let last = performance.now();
  let fpsFrames = 0, fpsTime = 0, fps = 0;
  let kills = 0;

  const frame = (now: number) => {
    requestAnimationFrame(frame);
    const frameDt = Math.min((now - last) / 1000, 0.25);
    last = now;

    // Online, the player's tank doesn't exist until the first snapshot arrives.
    const playerTank = session.world.tanks.get(playerId);
    if (playerTank) input.update(playerTank.yaw);
    const aim = playerTank ? solveAim(session.world, renderer, playerId) : { yaw: 0, pitch: 0, range: 0 };

    const { tanks, shells, events } = session.update(frameDt, input.sample(aim.yaw, aim.pitch));
    kills += events.filter((e) => e.type === 'destroyed' && e.byTankId === playerId).length;
    renderer.handleEvents(events);
    renderer.render(tanks, shells, playerId, input.camYaw, input.camPitch, frameDt);

    fpsFrames++;
    fpsTime += frameDt;
    if (fpsTime >= 0.5) { fps = Math.round(fpsFrames / fpsTime); fpsFrames = 0; fpsTime = 0; }

    const me = tanks.find((t) => t.id === playerId);
    if (!me || !playerTank) {
      hud.textContent = session.status();
      barrelRing.style.display = holdover.style.display = gunsight.style.display = 'none';
      return;
    }

    // Barrel ring: where the barrel points in a straight line. It lags the centre dot while the turret turns,
    // and it stops at the gun's elevation limits.
    const barrelPoint = me.alive ? barrelLineHit(session.world, playerId) : null;
    const ringScreen = barrelPoint ? renderer.toScreen(barrelPoint) : null;
    barrelRing.style.display = holdover.style.display = ringScreen ? 'block' : 'none';
    if (ringScreen) {
      barrelRing.style.transform = holdover.style.transform = `translate(${ringScreen.x}px, ${ringScreen.y}px)`;
      // Convert each holdover angle to pixels below the ring for the current field of view and window height.
      const pxPerTan = window.innerHeight / 2 / Math.tan(((renderer.camera.fov / 2) * Math.PI) / 180);
      holdoverMarks.forEach((el, i) => (el.style.top = `${Math.tan(holdoverAngles[i]) * pxPerTan}px`));
    }

    // Gunsight: where a shell would actually land, after gravity drop.
    const impact = me.alive && showImpact ? session.world.predictImpact(playerId) : null;
    const screen = impact ? renderer.toScreen(impact.point) : null;
    gunsight.style.display = screen ? 'block' : 'none';
    if (screen) {
      gunsight.style.transform = `translate(${screen.x}px, ${screen.y}px) rotate(45deg)`; // a diamond, rotated about its centre
      gunsight.classList.toggle('on-target', impact!.tankId !== null);
    }

    const surface = MATERIAL_PROPS[materialAt(session.map.terrain, me.x, me.z)].name;
    const gun = !me.alive ? `DESTROYED: respawning in ${Math.ceil(me.respawnTimer)} s`
      : me.reload > 0 ? `reloading ${me.reload.toFixed(1)} s` : 'READY';
    hud.textContent =
      `hp ${Math.ceil(me.hp).toString().padStart(3)}   gun ${gun.padEnd(16)}   kills ${kills}   ${session.status()}\n` +
      `speed ${(me.speed * 3.6).toFixed(0).padStart(3)} km/h   ${surface.padEnd(13)}   aim ${aim.range.toFixed(0)} m   ${fps} fps\n` +
      (input.pointerLocked
        ? 'WASD: drive   mouse: aim   click / Space: fire   C: recenter camera   G: impact marker   Esc: release mouse'
        : 'Click to capture the mouse');
  };
  requestAnimationFrame(frame);
}

/**
 * Find what the centre of the screen is on, and point the barrel straight at it.
 * There is no correction for shell drop: at long range the player aims high.
 * Aiming from the gun pivot, rather than along the camera ray, corrects the parallax between camera and gun.
 */
function solveAim(world: Sim, renderer: GameRenderer, playerId: number) {
  const cam = renderer.camera;
  const unit = cam.getWorldDirection(cam.position.clone());
  // Start the ray most of the way to the tank, so a wall or rock behind the tank (between it and the camera)
  // doesn't catch the aim and swing the turret round backwards.
  const start = cam.position.clone().addScaledVector(unit, CAM_RAY_SKIP);
  const dir = unit.multiplyScalar(AIM_RANGE);
  const origin = { x: start.x, y: start.y, z: start.z };
  const hit = world.raycast(origin, { x: dir.x, y: dir.y, z: dir.z }, 1, playerId);
  const target = hit?.point ?? { x: origin.x + dir.x, y: origin.y + dir.y, z: origin.z + dir.z };

  const { pivot } = world.tanks.get(playerId)!.muzzle();
  const dx = target.x - pivot.x, dy = target.y - pivot.y, dz = target.z - pivot.z;
  const d = Math.hypot(dx, dz);
  // Straight line from the gun pivot. The gun clamps this to its elevation limits.
  return { yaw: Math.atan2(dx, dz), pitch: Math.atan2(dy, d), range: Math.hypot(d, dy) };
}

/** Where the barrel's straight line (ignoring gravity) meets the world, or a far point along it. */
function barrelLineHit(world: Sim, playerId: number) {
  const { tip, dir } = world.tanks.get(playerId)!.muzzle();
  const ray = { x: dir.x * AIM_RANGE, y: dir.y * AIM_RANGE, z: dir.z * AIM_RANGE };
  return world.raycast(tip, ray, 1, playerId)?.point ?? { x: tip.x + ray.x, y: tip.y + ray.y, z: tip.z + ray.z };
}

main().catch((err) => {
  console.error(err);
  document.getElementById('hud')!.textContent = `Failed to start: ${err instanceof Error ? err.message : err}`;
});
