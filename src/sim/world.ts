import RAPIER from '@dimforge/rapier3d-compat';
import { DT, GRAVITY, TERRAIN_GROUPS } from './constants';
import { sanitizeInput, type TankInput } from './input';
import { generateMap, type MapDef } from './map';
import type { Terrain } from './terrain';
import { MEDIUM_TANK, Tank, type TankSpec, type TankState } from './tank';
import { SHELL_MAX_AGE, shellStep, type Shell, type Vec3 } from './ballistics';

let rapierReady: Promise<void> | null = null;
/** Load the Rapier WASM module. Safe to call more than once. */
export function initPhysics(): Promise<void> {
  rapierReady ??= RAPIER.init();
  return rapierReady;
}

export interface ShellState {
  id: number;
  x: number;
  y: number;
  z: number;
}

/** Things that happened during a tick. Clients use them for effects (and later the network will carry them). */
export type SimEvent =
  | { type: 'fire'; tankId: number; x: number; y: number; z: number }
  | { type: 'explode'; x: number; y: number; z: number; directHitTankId: number | null }
  | { type: 'damage'; tankId: number; amount: number; hp: number; byTankId: number }
  | { type: 'destroyed'; tankId: number; byTankId: number }
  | { type: 'respawn'; tankId: number };

export interface SimSnapshot {
  tick: number;
  tanks: TankState[];
  shells: ShellState[];
  /** Events from the tick that produced this snapshot. */
  events: SimEvent[];
}

export interface RayHit {
  point: Vec3;
  /** Set when the ray hit a tank. */
  tankId: number | null;
}

/** Splash distance is measured from the tank centre minus this, roughly the hull's half-width. */
const SPLASH_HULL_ALLOWANCE = 1.5;

/** The authoritative game simulation. Pure: no DOM, no network, no wall clock. */
export class Sim {
  readonly world: RAPIER.World;
  readonly map: MapDef;
  readonly tanks = new Map<number, Tank>();
  readonly shells: Shell[] = [];
  tick = 0;
  private events: SimEvent[] = [];
  private nextTankId = 1;
  private nextShellId = 1;
  /** Collider handle to tank, so ray hits can be attributed. */
  private readonly tankByCollider = new Map<number, Tank>();
  private readonly controller: RAPIER.KinematicCharacterController;

  private constructor(seed: number) {
    this.map = generateMap(seed);
    this.world = new RAPIER.World({ x: 0, y: -GRAVITY, z: 0 });
    this.world.timestep = DT;

    // Terrain heightfield. Tanks don't collide with it (they follow heightAt()). It's for shells and raycasts.
    this.world.createCollider(terrainColliderDesc(this.map.terrain).setCollisionGroups(TERRAIN_GROUPS));

    for (const o of this.map.obstacles) {
      if (o.kind === 'box') {
        this.world.createCollider(
          RAPIER.ColliderDesc.cuboid(o.hx, o.hy, o.hz)
            .setTranslation(o.x, o.y, o.z)
            .setRotation({ x: 0, y: Math.sin(o.yaw / 2), z: 0, w: Math.cos(o.yaw / 2) }),
        );
      } else {
        this.world.createCollider(RAPIER.ColliderDesc.cylinder(o.hy, o.radius).setTranslation(o.x, o.y, o.z));
      }
    }

    this.controller = this.world.createCharacterController(0.05);
    // The controller handles horizontal obstacle collisions only. Ground height and slopes come from the heightmap.
    this.controller.setSlideEnabled(true);
    this.controller.disableSnapToGround();
    this.controller.disableAutostep();
    this.controller.setApplyImpulsesToDynamicBodies(false);

    // Settle the broad phase so the first controller queries see the colliders.
    this.world.step();
  }

  static async create(seed: number): Promise<Sim> {
    await initPhysics();
    return new Sim(seed);
  }

  /** Spawn a tank. `id` is only for mirror worlds, which reuse the server's ids. Normally ids are assigned. */
  spawnTank(x: number, z: number, yaw = 0, spec: TankSpec = MEDIUM_TANK, id?: number): Tank {
    if (id !== undefined && this.tanks.has(id)) throw new Error(`tank ${id} already exists`);
    const tankId = id ?? this.nextTankId++;
    this.nextTankId = Math.max(this.nextTankId, tankId + 1);
    const tank = new Tank(RAPIER, this.world, this.map.terrain, tankId, spec, x, z, yaw);
    this.tanks.set(tank.id, tank);
    this.tankByCollider.set(tank.collider.handle, tank);
    return tank;
  }

  /** Remove a tank (for example when its player disconnects). Its shells keep flying. */
  removeTank(id: number): void {
    const tank = this.tanks.get(id);
    if (!tank) return;
    this.tankByCollider.delete(tank.collider.handle);
    this.world.removeRigidBody(tank.body); // also removes its collider
    this.tanks.delete(id);
  }

  /**
   * Mirror worlds only: make tanks moved with Tank.applyState() visible to raycasts.
   * Runs a physics step, which is cheap because the world has no dynamic bodies. It doesn't advance the game.
   */
  refreshQueries(): void {
    this.world.step();
  }

  /** Advance one fixed tick. Tanks with no input this tick receive neutral input and keep their aim. */
  step(inputs: ReadonlyMap<number, Partial<TankInput>>): void {
    this.events = [];
    const firing: Tank[] = [];
    for (const tank of this.tanks.values()) {
      if (!tank.alive) {
        tank.respawnTimer -= DT;
        if (tank.respawnTimer <= 0) {
          tank.respawn();
          this.events.push({ type: 'respawn', tankId: tank.id });
        }
        continue;
      }
      const input = sanitizeInput(inputs.get(tank.id), tank.yaw + tank.turretYaw, tank.gunPitch);
      if (tank.step(input, this.controller)) firing.push(tank);
    }
    this.world.step();

    // Move existing shells first, so a shell fired this tick isn't also advanced this tick.
    this.stepShells();
    for (const tank of firing) this.fire(tank);
    this.tick++;
  }

  /** Events from the most recent tick. */
  get lastEvents(): readonly SimEvent[] {
    return this.events;
  }

  snapshot(): SimSnapshot {
    return {
      tick: this.tick,
      tanks: [...this.tanks.values()].map((t) => t.state()),
      shells: this.shells.map((s) => ({ id: s.id, x: s.pos.x, y: s.pos.y, z: s.pos.z })),
      events: this.events,
    };
  }

  /**
   * Read-only ray query (the client uses it to find what the crosshair is on).
   * `dir` need not be normalised: the ray covers origin + dir * [0, maxToi].
   */
  raycast(origin: Vec3, dir: Vec3, maxToi = 1, excludeTankId?: number): RayHit | null {
    const exclude = excludeTankId !== undefined ? this.tanks.get(excludeTankId)?.collider : undefined;
    const hit = this.world.castRay(new RAPIER.Ray(origin, dir), maxToi, true, undefined, undefined, exclude);
    if (!hit) return null;
    const t = hit.timeOfImpact;
    return {
      point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t },
      tankId: this.tankByCollider.get(hit.collider.handle)?.id ?? null,
    };
  }

  /** Where a shell fired now from this tank would land, assuming nothing moves. Read-only. */
  predictImpact(tankId: number): RayHit | null {
    const tank = this.tanks.get(tankId);
    if (!tank) return null;
    const { pivot, tip, dir } = tank.muzzle();
    const inBarrel = this.raycast(pivot, sub(tip, pivot), 1, tankId);
    if (inBarrel) return inBarrel;
    let pos = tip;
    let vel = scale(dir, tank.spec.muzzleSpeed);
    for (let age = 0; age < SHELL_MAX_AGE && this.inBounds(pos); age += DT) {
      const { next, nextVel, seg } = shellStep(pos, vel);
      const hit = this.raycast(pos, seg, 1, tankId);
      if (hit) return hit;
      pos = next;
      vel = nextVel;
    }
    return null;
  }

  private fire(tank: Tank): void {
    const { pivot, tip, dir } = tank.muzzle();
    this.events.push({ type: 'fire', tankId: tank.id, x: tip.x, y: tip.y, z: tip.z });
    // If the barrel pokes into something (such as a wall the tank is pressed against), the shell bursts there.
    const inBarrel = this.raycast(pivot, sub(tip, pivot), 1, tank.id);
    if (inBarrel) {
      this.explode(inBarrel, tank.id);
      return;
    }
    this.shells.push({ id: this.nextShellId++, ownerId: tank.id, pos: tip, vel: scale(dir, tank.spec.muzzleSpeed), age: 0 });
  }

  /** Move every shell one tick, sweeping its path for hits so fast shells can't pass through thin walls. */
  private stepShells(): void {
    for (let i = this.shells.length - 1; i >= 0; i--) {
      const shell = this.shells[i];
      const { next, nextVel, seg } = shellStep(shell.pos, shell.vel);
      const hit = this.raycast(shell.pos, seg, 1, shell.ownerId);
      if (hit) {
        this.explode(hit, shell.ownerId);
        this.shells.splice(i, 1);
        continue;
      }
      shell.pos = next;
      shell.vel = nextVel;
      shell.age += DT;
      if (shell.age > SHELL_MAX_AGE || !this.inBounds(shell.pos)) this.shells.splice(i, 1);
    }
  }

  /** Direct-hit damage to the tank struck, plus splash damage to every living tank in range. */
  private explode(hit: RayHit, ownerId: number): void {
    const { point } = hit;
    this.events.push({ type: 'explode', x: point.x, y: point.y, z: point.z, directHitTankId: hit.tankId });
    // The owner may have disconnected since firing. Its shells still use the standard gun's damage.
    const spec = this.tanks.get(ownerId)?.spec ?? MEDIUM_TANK;
    for (const tank of this.tanks.values()) {
      if (!tank.alive) continue;
      const c = tank.body.translation();
      const d = Math.max(0, Math.hypot(c.x - point.x, c.y - point.y, c.z - point.z) - SPLASH_HULL_ALLOWANCE);
      let amount = d < spec.splashRadius ? spec.splashDamage * (1 - d / spec.splashRadius) : 0;
      if (tank.id === hit.tankId) amount += spec.directDamage;
      if (amount <= 0) continue;
      const destroyed = tank.damage(amount);
      this.events.push({ type: 'damage', tankId: tank.id, amount, hp: tank.hp, byTankId: ownerId });
      if (destroyed) this.events.push({ type: 'destroyed', tankId: tank.id, byTankId: ownerId });
    }
  }

  private inBounds(p: Vec3): boolean {
    const lim = this.map.size / 2 + 50;
    return Math.abs(p.x) < lim && Math.abs(p.z) < lim && p.y > -100 && p.y < 1000;
  }

  dispose(): void {
    this.world.free();
  }
}

/**
 * Build a Rapier heightfield from our row-major terrain. Rapier stores heights column-major, with
 * rows along Z and columns along X, centred on the origin. The smoke test checks this mapping by
 * raycasting against heightAt().
 */
function terrainColliderDesc(t: Terrain): RAPIER.ColliderDesc {
  const n = t.cells + 1;
  const colMajor = new Float32Array(n * n);
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) colMajor[ix * n + iz] = t.heights[iz * n + ix];
  }
  return RAPIER.ColliderDesc.heightfield(t.cells, t.cells, colMajor, { x: t.size, y: 1, z: t.size });
}

const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const scale = (a: Vec3, k: number): Vec3 => ({ x: a.x * k, y: a.y * k, z: a.z * k });
