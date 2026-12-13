import type RAPIER_NS from '@dimforge/rapier3d-compat';
import { DT } from './constants';
import type { TankInput } from './input';
import { approach, wrapAngle } from './math';

type Rapier = typeof RAPIER_NS;

/** Gap between the bottom of the hull collider and the ground. The collider never touches the ground. */
const GROUND_CLEARANCE = 0.3;
/** Rounded edges let the hull slide along walls instead of snagging on corners. */
const EDGE_RADIUS = 0.2;
/** The hull centre sits this far above ground + halfExtents.y. */
const RIDE_HEIGHT = 0.05;

/** Tuning for one tank type. More types (fast and fragile, heavy, artillery) come later. */
export interface TankSpec {
  halfExtents: { x: number; y: number; z: number }; // hull collider, metres
  maxForwardSpeed: number; // m/s
  maxReverseSpeed: number; // m/s
  acceleration: number; // m/s²
  braking: number; // m/s², used when throttle opposes motion or is released
  turnRate: number; // rad/s at standstill
  turretTurnRate: number; // rad/s
  maxSlopeDeg: number;
}

export const MEDIUM_TANK: TankSpec = {
  halfExtents: { x: 1.6, y: 0.6, z: 3.0 },
  maxForwardSpeed: 12,
  maxReverseSpeed: 5,
  acceleration: 8,
  braking: 14,
  turnRate: 1.4,
  turretTurnRate: 1.6,
  maxSlopeDeg: 35,
};

/** Plain, serialisable snapshot of one tank. This is what goes in network snapshots. */
export interface TankState {
  id: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** Turret yaw relative to the hull. */
  turretYaw: number;
  /** Signed forward speed, m/s. */
  speed: number;
}

export class Tank {
  speed = 0;
  yaw: number;
  turretYaw = 0;
  readonly body: RAPIER_NS.RigidBody;
  readonly collider: RAPIER_NS.Collider;

  constructor(
    R: Rapier,
    private readonly world: RAPIER_NS.World,
    readonly id: number,
    readonly spec: TankSpec,
    x: number,
    z: number,
    yaw: number,
  ) {
    this.yaw = yaw;
    const h = spec.halfExtents;
    this.body = world.createRigidBody(
      R.RigidBodyDesc.kinematicPositionBased()
        .setTranslation(x, h.y + RIDE_HEIGHT, z)
        .setRotation(yawQuat(yaw)),
    );
    // The hull collider's top matches halfExtents, and its bottom is raised by GROUND_CLEARANCE.
    // Ground contact comes from groundHeightAt(), not from physics, so the hull never scrapes the ground.
    const hy = h.y - GROUND_CLEARANCE / 2;
    const r = EDGE_RADIUS;
    this.collider = world.createCollider(
      R.ColliderDesc.roundCuboid(h.x - r, hy - r, h.z - r, r).setTranslation(0, GROUND_CLEARANCE / 2, 0),
      this.body,
    );
  }

  /** Advance one tick. Call this before world.step(). */
  step(
    input: TankInput,
    controller: RAPIER_NS.KinematicCharacterController,
    groundHeight: (x: number, z: number) => number,
  ): void {
    const s = this.spec;

    // Throttle: accelerate toward the target speed. Brake harder when reversing direction.
    const target = input.throttle >= 0 ? input.throttle * s.maxForwardSpeed : input.throttle * s.maxReverseSpeed;
    const opposing = target === 0 || Math.sign(target) !== Math.sign(this.speed);
    const rate = opposing && this.speed !== 0 ? s.braking : s.acceleration;
    this.speed = approach(this.speed, target, rate * DT);

    // Steering: the tank turns a bit slower at top speed. It can pivot in place.
    const speedFrac = Math.abs(this.speed) / s.maxForwardSpeed;
    const turn = input.steer * s.turnRate * (1 - 0.35 * speedFrac);
    // Steering is reversed when driving backwards, as in a car, which feels natural in third person.
    const newYaw = wrapAngle(this.yaw + turn * (this.speed < -0.1 ? -1 : 1) * DT);
    if (newYaw !== this.yaw && !this.rotationBlocked(newYaw)) this.yaw = newYaw;

    // Turret: rotate toward the world aim yaw at a limited rate (relative to the hull).
    const desiredRel = wrapAngle(input.aimYaw - this.yaw);
    const diff = wrapAngle(desiredRel - this.turretYaw);
    const maxStep = s.turretTurnRate * DT;
    this.turretYaw = wrapAngle(this.turretYaw + Math.max(-maxStep, Math.min(maxStep, diff)));

    // Horizontal movement through the character controller (obstacles only).
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    controller.computeColliderMovement(this.collider, { x: fx * this.speed * DT, y: 0, z: fz * this.speed * DT });
    const moved = controller.computedMovement();

    // If an obstacle blocked forward motion, shed speed so the tank doesn't push into a wall at full throttle.
    const actualForward = (moved.x * fx + moved.z * fz) / DT;
    if (Math.abs(actualForward) < Math.abs(this.speed)) {
      this.speed = Math.sign(this.speed) * Math.abs(actualForward);
    }

    const p = this.body.translation();
    const nx = p.x + moved.x, nz = p.z + moved.z;
    const ny = groundHeight(nx, nz) + s.halfExtents.y + RIDE_HEIGHT;
    this.body.setNextKinematicTranslation({ x: nx, y: ny, z: nz });
    this.body.setNextKinematicRotation(yawQuat(this.yaw));
  }

  /** Would turning to `yaw` push the hull into something it isn't already overlapping? */
  private rotationBlocked(yaw: number): boolean {
    const pos = this.collider.translation();
    const hitNew = this.world.intersectionWithShape(pos, yawQuat(yaw), this.collider.shape, undefined, undefined, this.collider);
    if (!hitNew) return false;
    // Already overlapping at the current yaw: allow the turn so the tank can't get stuck.
    const hitOld = this.world.intersectionWithShape(pos, yawQuat(this.yaw), this.collider.shape, undefined, undefined, this.collider);
    return !hitOld;
  }

  state(): TankState {
    const p = this.body.translation();
    return { id: this.id, x: p.x, y: p.y, z: p.z, yaw: this.yaw, turretYaw: this.turretYaw, speed: this.speed };
  }
}

function yawQuat(yaw: number) {
  return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
}
