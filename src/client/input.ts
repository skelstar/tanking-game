import type { TankInput } from '../sim/input';
import { clamp, wrapAngle } from '../sim/math';

/**
 * Keyboard and mouse to TankInput, plus the camera orbit angles.
 * WASD or arrow keys drive the hull. The mouse (pointer lock) orbits the camera, and the turret follows the camera yaw.
 */
export class PlayerInput {
  /** Camera yaw around the tank in world space. Yaw 0 looks along +Z. */
  camYaw = 0;
  /** Camera pitch: positive looks down at the tank from above. */
  camPitch = 0.25;
  private keys = new Set<string>();
  private recenterRequested = false;

  constructor(private readonly element: HTMLElement) {
    window.addEventListener('keydown', (e) => {
      this.keys.add(e.code);
      if (e.code === 'KeyC') this.recenterRequested = true;
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());

    element.addEventListener('click', () => {
      if (document.pointerLockElement !== element) element.requestPointerLock();
    });
    document.addEventListener('mousemove', (e) => {
      if (document.pointerLockElement !== element) return;
      const sens = 0.0025;
      this.camYaw = wrapAngle(this.camYaw - e.movementX * sens);
      this.camPitch = clamp(this.camPitch + e.movementY * sens, -0.1, 1.2);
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

  sample(): TankInput {
    const k = this.keys;
    const fwd = k.has('KeyW') || k.has('ArrowUp');
    const back = k.has('KeyS') || k.has('ArrowDown');
    const left = k.has('KeyA') || k.has('ArrowLeft');
    const right = k.has('KeyD') || k.has('ArrowRight');
    return {
      throttle: (fwd ? 1 : 0) - (back ? 1 : 0),
      steer: (left ? 1 : 0) - (right ? 1 : 0),
      aimYaw: this.camYaw,
    };
  }
}
