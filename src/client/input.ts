import type { TankInput } from '../sim/input';
import { clamp, wrapAngle } from '../sim/math';

/**
 * Keyboard and mouse input, plus the camera orbit angles.
 * WASD or arrow keys drive the hull. The mouse (pointer lock) orbits the camera. The left mouse button or Space fires.
 * The barrel points straight at whatever is at the centre of the screen: main.ts works out the aim and passes it to sample().
 */
export class PlayerInput {
  /** Camera yaw around the tank in world space. Yaw 0 looks along +Z. */
  camYaw = 0;
  /** Camera pitch: positive looks down at the tank from above, negative looks up toward the horizon. */
  camPitch = 0.2;
  private keys = new Set<string>();
  private mouseDown = false;
  private recenterRequested = false;

  constructor(private readonly element: HTMLElement) {
    window.addEventListener('keydown', (e) => {
      this.keys.add(e.code);
      if (e.code === 'KeyC') this.recenterRequested = true;
      if (e.code === 'Space') e.preventDefault();
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => {
      this.keys.clear();
      this.mouseDown = false;
    });

    element.addEventListener('mousedown', (e) => {
      if (document.pointerLockElement !== element) {
        element.requestPointerLock();
        return; // the click that captures the mouse doesn't fire
      }
      if (e.button === 0) this.mouseDown = true;
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.mouseDown = false;
    });
    document.addEventListener('mousemove', (e) => {
      if (document.pointerLockElement !== element) return;
      const sens = 0.0022;
      this.camYaw = wrapAngle(this.camYaw - e.movementX * sens);
      this.camPitch = clamp(this.camPitch + e.movementY * sens, -0.3, 1.2);
    });
  }

  get pointerLocked(): boolean {
    return document.pointerLockElement === this.element;
  }

  /** Call this once per frame with the hull yaw. "C" snaps the camera behind the hull. */
  update(hullYaw: number): void {
    if (this.recenterRequested) {
      this.camYaw = hullYaw;
      this.recenterRequested = false;
    }
  }

  /** Build this tick's input. `aimYaw` and `aimPitch` are the world-space gun direction main.ts solved for. */
  sample(aimYaw: number, aimPitch: number): TankInput {
    const k = this.keys;
    const fwd = k.has('KeyW') || k.has('ArrowUp');
    const back = k.has('KeyS') || k.has('ArrowDown');
    const left = k.has('KeyA') || k.has('ArrowLeft');
    const right = k.has('KeyD') || k.has('ArrowRight');
    return {
      throttle: (fwd ? 1 : 0) - (back ? 1 : 0),
      steer: (left ? 1 : 0) - (right ? 1 : 0),
      aimYaw,
      aimPitch,
      fire: (this.mouseDown && this.pointerLocked) || k.has('Space'),
    };
  }
}
