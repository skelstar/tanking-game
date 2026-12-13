import type RAPIER_NS from '@dimforge/rapier3d-compat';
import { DT, TANK_QUERY_GROUPS } from './constants';
import type { TankInput } from './input';
import { approach, clamp, wrapAngle } from './math';
import { gradientAt, heightAt, type Terrain } from './terrain';
import { MATERIAL_PROPS, materialAt } from './materials';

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
  maxForwardSpeed: number; // m/s on grass. Surface materials scale it.
  maxReverseSpeed: number; // m/s
  acceleration: number; // m/s²
  braking: number; // m/s², used when throttle opposes motion or is released
  turnRate: number; // rad/s at standstill
  turretTurnRate: number; // rad/s
  /** Slopes steeper than this can't be climbed, and the tank slides back down them. */
  maxSlopeDeg: number;
  /** Fraction of top speed lost when climbing at maxSlopeDeg. It scales linearly with grade. */
  climbSlowdown: number;
}

export const MEDIUM_TANK: TankSpec = {
  halfExtents: { x: 1.6, y: 0.6, z: 3.0 },
  maxForwardSpeed: 35 / 3.6, // 35 km/h
  maxReverseSpeed: 15 / 3.6, // 15 km/h
  acceleration: 8,
  braking: 14,
  turnRate: 1.4,
  turretTurnRate: 1.6,
  maxSlopeDeg: 35,
  climbSlowdown: 0.6,
};

/** Speed a tank slides downhill when it stands on a slope steeper than maxSlopeDeg, in m/s. */
const STEEP_SLIDE_SPEED = 3;

/** Plain, serialisable snapshot of one tank. This is what goes in network snapshots. */
export interface TankState {
  id: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** Nose-up angle from the terrain under the tank (radians). */
  pitch: number;
  /** Left-side-up angle from the terrain under the tank (radians). */
  roll: number;
  /** Turret yaw relative to the hull. */
  turretYaw: number;
  /** Signed forward speed, m/s. */
  speed: number;
}

export class Tank {
  speed = 0;
  yaw: number;
  turretYaw = 0;
  pitch = 0;
  roll = 0;
  private readonly tanMaxSlope: number;
  readonly body: RAPIER_NS.RigidBody;
  readonly collider: RAPIER_NS.Collider;

  constructor(
    R: Rapier,
    private readonly world: RAPIER_NS.World,
    private readonly terrain: Terrain,
    readonly id: number,
    readonly spec: TankSpec,
    x: number,
    z: number,
    yaw: number,
  ) {
    this.yaw = yaw;
    this.tanMaxSlope = Math.tan((spec.maxSlopeDeg * Math.PI) / 180);
    const h = spec.halfExtents;
    const pose = this.groundPose(x, z, yaw);
    this.pitch = pose.pitch;
    this.roll = pose.roll;
    this.body = world.createRigidBody(
      R.RigidBodyDesc.kinematicPositionBased()
        .setTranslation(x, pose.y, z)
        .setRotation(yawQuat(yaw)),
    );
    // The hull collider's top matches halfExtents, and its bottom is raised by GROUND_CLEARANCE.
    // Ground contact comes from the heightmap, not from physics, so the hull never scrapes the ground.
    // The collider stays upright (yaw only). Pitch and roll are for display and aiming.
    const hy = h.y - GROUND_CLEARANCE / 2;
    const r = EDGE_RADIUS;
    this.collider = world.createCollider(
      R.ColliderDesc.roundCuboid(h.x - r, hy - r, h.z - r, r).setTranslation(0, GROUND_CLEARANCE / 2, 0),
      this.body,
    );
  }

  /** Advance one tick. Call this before world.step(). */
  step(input: TankInput, controller: RAPIER_NS.KinematicCharacterController): void {
    const s = this.spec;
    const p = this.body.translation();

    // Surface under the tank: scales top speed, acceleration, braking and turning.
    const surface = MATERIAL_PROPS[materialAt(this.terrain, p.x, p.z)];

    // Throttle: accelerate toward the target speed. Brake harder when reversing direction.
    let target = (input.throttle >= 0 ? input.throttle * s.maxForwardSpeed : input.throttle * s.maxReverseSpeed) * surface.speed;
    // Climbing slows the tank in proportion to the uphill grade along the direction of travel.
    const g0 = gradientAt(this.terrain, p.x, p.z);
    const gradeAhead = (g0.x * Math.sin(this.yaw) + g0.z * Math.cos(this.yaw)) * Math.sign(target);
    if (gradeAhead > 0) target *= 1 - s.climbSlowdown * clamp(gradeAhead / this.tanMaxSlope, 0, 1);
    const opposing = target === 0 || Math.sign(target) !== Math.sign(this.speed);
    const rate = (opposing && this.speed !== 0 ? s.braking : s.acceleration) * surface.traction;
    this.speed = approach(this.speed, target, rate * DT);

    // Steering: the tank turns a bit slower at top speed. It can pivot in place.
    const speedFrac = Math.abs(this.speed) / s.maxForwardSpeed;
    const grip = Math.min(1, 0.6 + 0.4 * surface.traction); // slippery ground turns slower
    const turn = input.steer * s.turnRate * grip * (1 - 0.35 * Math.min(1, speedFrac));
    // Steering is reversed when driving backwards, as in a car, which feels natural in third person.
    const newYaw = wrapAngle(this.yaw + turn * (this.speed < -0.1 ? -1 : 1) * DT);
    if (newYaw !== this.yaw && !this.rotationBlocked(newYaw)) this.yaw = newYaw;

    // Turret: rotate toward the world aim yaw at a limited rate (relative to the hull).
    const desiredRel = wrapAngle(input.aimYaw - this.yaw);
    const diff = wrapAngle(desiredRel - this.turretYaw);
    const maxStep = s.turretTurnRate * DT;
    this.turretYaw = wrapAngle(this.turretYaw + Math.max(-maxStep, Math.min(maxStep, diff)));

    // Desired horizontal movement: driving, plus sliding downhill on slopes that are too steep.
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    let dx = fx * this.speed * DT, dz = fz * this.speed * DT;
    const slope0 = Math.hypot(g0.x, g0.z);
    if (slope0 > this.tanMaxSlope) {
      dx -= (g0.x / slope0) * STEEP_SLIDE_SPEED * DT;
      dz -= (g0.z / slope0) * STEEP_SLIDE_SPEED * DT;
    }
    // Don't climb onto ground that is too steep: remove the uphill part of the move.
    const g1 = gradientAt(this.terrain, p.x + dx, p.z + dz);
    const slope1 = Math.hypot(g1.x, g1.z);
    if (slope1 > this.tanMaxSlope) {
      const up = (dx * g1.x + dz * g1.z) / slope1;
      if (up > 0) {
        dx -= (up * g1.x) / slope1;
        dz -= (up * g1.z) / slope1;
      }
    }

    // Obstacles: the character controller resolves horizontal collisions. Terrain is excluded.
    controller.computeColliderMovement(this.collider, { x: dx, y: 0, z: dz }, undefined, TANK_QUERY_GROUPS);
    const moved = controller.computedMovement();

    // If an obstacle or steep slope blocked forward motion, shed speed so the tank doesn't keep pushing.
    const actualForward = (moved.x * fx + moved.z * fz) / DT;
    if (Math.sign(actualForward) !== Math.sign(this.speed)) this.speed = 0;
    else if (Math.abs(actualForward) < Math.abs(this.speed)) this.speed = actualForward;

    const nx = p.x + moved.x, nz = p.z + moved.z;
    const pose = this.groundPose(nx, nz, this.yaw);
    this.pitch = pose.pitch;
    this.roll = pose.roll;
    this.body.setNextKinematicTranslation({ x: nx, y: pose.y, z: nz });
    this.body.setNextKinematicRotation(yawQuat(this.yaw));
  }

  /** Hull height, pitch and roll, from terrain samples at the hull's front, back, left and right. */
  private groundPose(x: number, z: number, yaw: number) {
    const h = this.spec.halfExtents;
    const fx = Math.sin(yaw), fz = Math.cos(yaw); // forward
    const lx = Math.cos(yaw), lz = -Math.sin(yaw); // left
    const t = this.terrain;
    const front = heightAt(t, x + fx * h.z, z + fz * h.z);
    const back = heightAt(t, x - fx * h.z, z - fz * h.z);
    const left = heightAt(t, x + lx * h.x, z + lz * h.x);
    const right = heightAt(t, x - lx * h.x, z - lz * h.x);
    const centre = heightAt(t, x, z);
    // On a crest the centre is higher than the average of the samples. Use it so the hull doesn't sink in.
    const ground = Math.max((front + back + left + right) / 4, centre);
    return {
      y: ground + h.y + RIDE_HEIGHT,
      pitch: Math.atan2(front - back, 2 * h.z),
      roll: Math.atan2(left - right, 2 * h.x),
    };
  }

  /** Would turning to `yaw` push the hull into something it isn't already overlapping? */
  private rotationBlocked(yaw: number): boolean {
    const pos = this.collider.translation();
    const hitNew = this.world.intersectionWithShape(pos, yawQuat(yaw), this.collider.shape, undefined, TANK_QUERY_GROUPS, this.collider);
    if (!hitNew) return false;
    // Already overlapping at the current yaw: allow the turn so the tank can't get stuck.
    const hitOld = this.world.intersectionWithShape(pos, yawQuat(this.yaw), this.collider.shape, undefined, TANK_QUERY_GROUPS, this.collider);
    return !hitOld;
  }

  state(): TankState {
    const p = this.body.translation();
    return {
      id: this.id, x: p.x, y: p.y, z: p.z,
      yaw: this.yaw, pitch: this.pitch, roll: this.roll,
      turretYaw: this.turretYaw, speed: this.speed,
    };
  }
}

function yawQuat(yaw: number) {
  return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
}
