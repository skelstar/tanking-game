import RAPIER from '@dimforge/rapier3d-compat';
import { DT, GRAVITY } from './constants';
import { sanitizeInput, type TankInput } from './input';
import { generateMap, groundHeightAt, type MapDef } from './map';
import { MEDIUM_TANK, Tank, type TankSpec, type TankState } from './tank';

let rapierReady: Promise<void> | null = null;
/** Load the Rapier WASM module. Safe to call more than once. */
export function initPhysics(): Promise<void> {
  rapierReady ??= RAPIER.init();
  return rapierReady;
}

export interface SimSnapshot {
  tick: number;
  tanks: TankState[];
}

/** The authoritative game simulation. Pure: no DOM, no network, no wall clock. */
export class Sim {
  readonly world: RAPIER.World;
  readonly map: MapDef;
  readonly tanks = new Map<number, Tank>();
  tick = 0;
  private nextTankId = 1;
  private readonly controller: RAPIER.KinematicCharacterController;

  private constructor(seed: number) {
    this.map = generateMap(seed);
    this.world = new RAPIER.World({ x: 0, y: -GRAVITY, z: 0 });
    this.world.timestep = DT;

    // Flat ground: a thick slab with its top face at y = 0. A heightfield replaces it later.
    const half = this.map.size / 2;
    this.world.createCollider(RAPIER.ColliderDesc.cuboid(half, 0.5, half).setTranslation(0, -0.5, 0));

    for (const o of this.map.obstacles) {
      if (o.kind === 'box') {
        this.world.createCollider(
          RAPIER.ColliderDesc.cuboid(o.hx, o.hy, o.hz)
            .setTranslation(o.x, o.hy, o.z)
            .setRotation({ x: 0, y: Math.sin(o.yaw / 2), z: 0, w: Math.cos(o.yaw / 2) }),
        );
      } else {
        this.world.createCollider(RAPIER.ColliderDesc.cylinder(o.hy, o.radius).setTranslation(o.x, o.hy, o.z));
      }
    }

    this.controller = this.world.createCharacterController(0.05);
    // The controller handles horizontal obstacle collisions only. Ground height comes from groundHeightAt().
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

  spawnTank(x: number, z: number, yaw = 0, spec: TankSpec = MEDIUM_TANK): Tank {
    const tank = new Tank(RAPIER, this.world, this.nextTankId++, spec, x, z, yaw);
    this.tanks.set(tank.id, tank);
    return tank;
  }

  /** Advance one fixed tick. Tanks with no input this tick receive neutral input and keep their aim. */
  step(inputs: ReadonlyMap<number, Partial<TankInput>>): void {
    const ground = (x: number, z: number) => groundHeightAt(this.map, x, z);
    for (const tank of this.tanks.values()) {
      const fallbackAim = tank.yaw + tank.turretYaw;
      tank.step(sanitizeInput(inputs.get(tank.id), fallbackAim), this.controller, ground);
    }
    this.world.step();
    this.tick++;
  }

  snapshot(): SimSnapshot {
    return { tick: this.tick, tanks: [...this.tanks.values()].map((t) => t.state()) };
  }

  dispose(): void {
    this.world.free();
  }
}
