import * as THREE from 'three';
import type { MapDef } from '../sim/map';
import { gradientAt, heightAt, type Terrain } from '../sim/terrain';
import { Material } from '../sim/materials';
import { BARREL_LENGTH, GUN_PIVOT_Y, GUN_PIVOT_Z, MEDIUM_TANK, type TankState } from '../sim/tank';
import type { ShellState, SimEvent } from '../sim/world';
import { Effects } from './effects';

const CAM_DISTANCE = 14;
/** The camera looks at a point this far above the tank, so the crosshair sits above the hull and can aim far. */
const CAM_LOOK_HEIGHT = 3.2;
const WRECK_SMOKE_INTERVAL = 0.35; // seconds between smoke puffs from each wreck

export class GameRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(65, 1, 0.1, 1000);
  private readonly sun: THREE.DirectionalLight;
  private readonly tankMeshes = new Map<number, TankMesh>();
  private readonly shellMeshes = new Map<number, THREE.Mesh>();
  private readonly shellGeo = new THREE.SphereGeometry(0.22, 8, 6);
  private readonly shellMat = new THREE.MeshBasicMaterial({ color: 0xffe08a });
  private readonly effects: Effects;
  private readonly terrain: Terrain;
  private lastStates = new Map<number, TankState>();

  constructor(container: HTMLElement, map: MapDef) {
    this.terrain = map.terrain;
    this.effects = new Effects(this.scene);
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(this.renderer.domElement);

    const sky = new THREE.Color(0x9cc7e8);
    this.scene.background = sky;
    this.scene.fog = new THREE.Fog(sky, 120, 380);

    this.scene.add(new THREE.HemisphereLight(0xdfefff, 0x4a5a3a, 1.2));
    this.sun = new THREE.DirectionalLight(0xffffff, 2.2);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = sc.bottom = -60;
    sc.right = sc.top = 60;
    sc.near = 1;
    sc.far = 300;
    this.scene.add(this.sun, this.sun.target);

    this.buildMap(map);
    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  private resize(): void {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private buildMap(map: MapDef): void {
    const ground = new THREE.Mesh(
      terrainGeometry(map.terrain),
      new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true }),
    );
    ground.receiveShadow = true;
    this.scene.add(ground);

    // Lakes: one flat translucent sheet at the water level. Terrain above it hides it.
    const water = new THREE.Mesh(
      new THREE.PlaneGeometry(map.size, map.size),
      new THREE.MeshLambertMaterial({ color: 0x3f7fae, transparent: true, opacity: 0.72, depthWrite: false }),
    );
    water.rotation.x = -Math.PI / 2;
    water.position.y = map.terrain.waterLevel;
    water.renderOrder = 1;
    this.scene.add(water);

    const boxMat = new THREE.MeshLambertMaterial({ color: 0xb8a58a });
    const wallMat = new THREE.MeshLambertMaterial({ color: 0x7d7a74 });
    const rockMat = new THREE.MeshLambertMaterial({ color: 0x8a8f96, flatShading: true });
    const boxGeo = new THREE.BoxGeometry(1, 1, 1);
    const rockGeo = new THREE.CylinderGeometry(1, 1.15, 1, 7);

    for (const o of map.obstacles) {
      let m: THREE.Mesh;
      if (o.kind === 'box') {
        const isPerimeter = Math.max(o.hx, o.hz) >= map.size / 2;
        m = new THREE.Mesh(boxGeo, isPerimeter ? wallMat : boxMat);
        m.scale.set(o.hx * 2, o.hy * 2, o.hz * 2);
        m.rotation.y = o.yaw;
        m.position.set(o.x, o.y, o.z);
      } else {
        m = new THREE.Mesh(rockGeo, rockMat);
        m.scale.set(o.radius, o.hy * 2, o.radius);
        m.position.set(o.x, o.y, o.z);
      }
      m.castShadow = m.receiveShadow = true;
      this.scene.add(m);
    }
  }

  /** Spawn effects for sim events (call with every event from the ticks run since the last frame). */
  handleEvents(events: SimEvent[]): void {
    for (const e of events) {
      if (e.type === 'fire') this.effects.muzzleFlash(new THREE.Vector3(e.x, e.y, e.z));
      else if (e.type === 'explode') this.effects.explosion(new THREE.Vector3(e.x, e.y, e.z), e.directHitTankId !== null);
      else if (e.type === 'destroyed') {
        const t = this.lastStates.get(e.tankId);
        if (t) this.effects.destroyed(new THREE.Vector3(t.x, t.y + 0.8, t.z));
      }
    }
  }

  /**
   * Render one frame. `tanks` and `shells` are interpolated states. The camera orbits `followId`.
   * `dt` is the real frame time, used only for effects.
   */
  render(tanks: TankState[], shells: ShellState[], followId: number, camYaw: number, camPitch: number, dt: number): void {
    const seen = new Set<number>();
    for (const t of tanks) {
      seen.add(t.id);
      let mesh = this.tankMeshes.get(t.id);
      if (!mesh) {
        mesh = new TankMesh(t.id === followId ? 0x4f7a3a : 0x8a5a3a, t.id !== followId);
        this.tankMeshes.set(t.id, mesh);
        this.scene.add(mesh.root, mesh.hpBar);
      }
      mesh.update(t);
      if (!t.alive && mesh.tickSmoke(dt)) this.effects.smokePuff(new THREE.Vector3(t.x, t.y + 1.2, t.z));
      this.lastStates.set(t.id, t);
    }
    for (const [id, mesh] of this.tankMeshes) {
      if (!seen.has(id)) {
        this.scene.remove(mesh.root, mesh.hpBar);
        this.tankMeshes.delete(id);
      }
    }

    // Shells: create, move and remove meshes to match the snapshot.
    const live = new Set<number>();
    for (const sh of shells) {
      live.add(sh.id);
      let m = this.shellMeshes.get(sh.id);
      if (!m) {
        m = new THREE.Mesh(this.shellGeo, this.shellMat);
        this.shellMeshes.set(sh.id, m);
        this.scene.add(m);
      }
      m.position.set(sh.x, sh.y, sh.z);
    }
    for (const [id, m] of this.shellMeshes) {
      if (!live.has(id)) {
        this.scene.remove(m);
        this.shellMeshes.delete(id);
      }
    }

    this.effects.update(dt);

    const target = tanks.find((t) => t.id === followId);
    if (target) {
      const look = new THREE.Vector3(target.x, target.y + CAM_LOOK_HEIGHT, target.z);
      const cp = Math.cos(camPitch);
      const offset = new THREE.Vector3(
        -Math.sin(camYaw) * cp * CAM_DISTANCE,
        Math.sin(camPitch) * CAM_DISTANCE,
        -Math.cos(camYaw) * cp * CAM_DISTANCE,
      );
      this.camera.position.copy(look).add(offset);
      // Keep the camera above the terrain (hills behind the tank would otherwise swallow it).
      const groundY = heightAt(this.terrain, this.camera.position.x, this.camera.position.z);
      this.camera.position.y = Math.max(this.camera.position.y, groundY + 1.2);
      this.camera.lookAt(look);

      // Keep the shadow frustum centred on the player.
      this.sun.position.set(target.x + 40, target.y + 80, target.z + 25);
      this.sun.target.position.set(target.x, target.y, target.z);
    }

    this.renderer.render(this.scene, this.camera);
  }

  /** Project a world point to CSS pixels, or null if it's behind the camera. */
  toScreen(p: { x: number; y: number; z: number }): { x: number; y: number } | null {
    const v = new THREE.Vector3(p.x, p.y, p.z).project(this.camera);
    if (v.z > 1) return null;
    return { x: ((v.x + 1) / 2) * window.innerWidth, y: ((1 - v.y) / 2) * window.innerHeight };
  }
}

class TankMesh {
  readonly root = new THREE.Group();
  /** Health bar, added to the scene separately so it doesn't tilt with the hull. */
  readonly hpBar = new THREE.Group();
  /** Pitch and roll are applied after yaw, so the hull tilts with the ground in its own frame. */
  private readonly tilt = new THREE.Group();
  private readonly turret = new THREE.Group();
  private readonly gun = new THREE.Group();
  private readonly bodyMat: THREE.MeshLambertMaterial;
  private readonly color: THREE.Color;
  private readonly hpFill: THREE.Sprite;
  private wasAlive = true;
  private smokeTimer = 0;

  constructor(color: number, showHpBar: boolean) {
    this.color = new THREE.Color(color);
    this.bodyMat = new THREE.MeshLambertMaterial({ color });
    const body = this.bodyMat;
    const dark = new THREE.MeshLambertMaterial({ color: 0x2b2b2b });

    // The root sits at the collider centre (hull centre). Hull half extents are 1.6 x 0.6 x 3.0.
    const hull = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.9, 5.6), body);
    hull.position.y = 0.1;
    const glacis = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.5, 1.0), body);
    glacis.position.set(0, 0.25, 2.9);
    glacis.rotation.x = 0.6;
    const trackGeo = new THREE.BoxGeometry(0.5, 1.0, 6.0);
    const trackL = new THREE.Mesh(trackGeo, dark);
    trackL.position.set(1.35, -0.1, 0);
    const trackR = trackL.clone();
    trackR.position.x = -1.35;

    // Turret ring sits 0.55 above the hull centre. The gun pivot matches the sim's GUN_PIVOT_Y and GUN_PIVOT_Z.
    const turretY = 0.55;
    const turretBase = new THREE.Mesh(new THREE.CylinderGeometry(1.0, 1.15, 0.7, 10), body);
    turretBase.position.y = 0.35;
    const mantlet = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.45, 0.5), body);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, BARREL_LENGTH, 8), dark);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.z = BARREL_LENGTH / 2;
    this.gun.add(mantlet, barrel);
    this.gun.position.set(0, GUN_PIVOT_Y - turretY, GUN_PIVOT_Z);
    this.turret.add(turretBase, this.gun);
    this.turret.position.y = turretY;

    this.tilt.add(hull, glacis, trackL, trackR, this.turret);
    this.root.add(this.tilt);
    this.root.traverse((o) => {
      if (o instanceof THREE.Mesh) o.castShadow = o.receiveShadow = true;
    });

    // Health bar: a dark background with a green fill, sized in screen space.
    const W = 0.07, H = 0.009;
    const bg = new THREE.Sprite(new THREE.SpriteMaterial({ color: 0x1a1a1a, sizeAttenuation: false, depthWrite: false }));
    bg.scale.set(W, H, 1);
    this.hpFill = new THREE.Sprite(new THREE.SpriteMaterial({ color: 0x6ee05a, sizeAttenuation: false, depthWrite: false }));
    this.hpFill.scale.set(W, H * 0.7, 1);
    this.hpFill.renderOrder = 1;
    this.hpBar.add(bg, this.hpFill);
    this.hpBar.visible = showHpBar;
  }

  update(s: TankState): void {
    this.root.position.set(s.x, s.y, s.z);
    this.root.rotation.y = s.yaw;
    // Three.js: +X rotation dips +Z (the nose) down, and +Z rotation lifts +X (the left side).
    this.tilt.rotation.set(-s.pitch, 0, s.roll, 'YXZ');
    this.turret.rotation.y = s.turretYaw;
    this.gun.rotation.x = -s.gunPitch;

    if (s.alive !== this.wasAlive) {
      this.wasAlive = s.alive;
      // Wrecks: scorched hull, with the turret knocked askew.
      this.bodyMat.color.copy(s.alive ? this.color : new THREE.Color(0x2a2724));
      this.turret.rotation.z = s.alive ? 0 : 0.25;
      this.turret.position.x = s.alive ? 0 : 0.3;
    }

    // Health bar above the tank. The fill shrinks from the right: a sprite's centre can be moved to anchor its left edge.
    const frac = s.hp / MEDIUM_TANK.maxHp;
    this.hpBar.position.set(s.x, s.y + 3.2, s.z);
    this.hpBar.children[0].visible = this.hpFill.visible = s.alive;
    if (frac > 0) {
      this.hpFill.scale.x = 0.07 * frac;
      this.hpFill.center.set(0.5 / frac, 0.5);
      (this.hpFill.material as THREE.SpriteMaterial).color.setHex(frac > 0.5 ? 0x6ee05a : frac > 0.25 ? 0xf0c040 : 0xe0503a);
    }
  }

  /** For wrecks: returns true when it's time to emit another smoke puff. */
  tickSmoke(dt: number): boolean {
    this.smokeTimer -= dt;
    if (this.smokeTimer > 0) return false;
    this.smokeTimer = WRECK_SMOKE_INTERVAL;
    return true;
  }
}

/**
 * Terrain mesh from the shared heightmap. It is built in world coordinates, with vertex (ix, iz) at
 * terrain sample (ix, iz). Colours: grass by height, with grey rock on slopes too steep to climb.
 */
function terrainGeometry(t: Terrain): THREE.BufferGeometry {
  const n = t.cells + 1;
  const half = t.size / 2;
  const positions = new Float32Array(n * n * 3);
  const colors = new Float32Array(n * n * 3);
  const low = new THREE.Color(0x5b7d3f), high = new THREE.Color(0xa3a56a);
  const dirt = new THREE.Color(0x8a7650), rock = new THREE.Color(0x7c7c78);
  const surfaceColor: Partial<Record<Material, THREE.Color>> = {
    [Material.Road]: new THREE.Color(0x77705f),
    [Material.Mud]: new THREE.Color(0x4f3d29),
    [Material.Sand]: new THREE.Color(0xd2c08a),
    [Material.Water]: new THREE.Color(0x6b6248), // lake bed
  };
  const maxSteep = Math.tan((35 * Math.PI) / 180);
  let minH = Infinity, maxH = -Infinity;
  for (const h of t.heights) { minH = Math.min(minH, h); maxH = Math.max(maxH, h); }
  const c = new THREE.Color();

  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) {
      const i = iz * n + ix;
      const x = ix * t.cell - half, z = iz * t.cell - half, y = t.heights[i];
      positions.set([x, y, z], i * 3);

      // Small deterministic jitter breaks up the colour banding without needing a texture.
      const jitter = (((ix * 73856093) ^ (iz * 19349663)) & 255) / 255 - 0.5;
      c.copy(low).lerp(high, THREE.MathUtils.clamp((y - minH) / (maxH - minH || 1) + jitter * 0.08, 0, 1));
      const g = gradientAt(t, x, z);
      const slope = Math.hypot(g.x, g.z);
      if (slope > maxSteep * 0.7) c.lerp(dirt, THREE.MathUtils.clamp((slope / maxSteep - 0.7) / 0.3, 0, 1));
      const surface = surfaceColor[t.materials[i] as Material];
      if (surface) c.copy(surface).offsetHSL(0, 0, jitter * 0.04);
      if (slope > maxSteep) c.copy(rock);
      colors.set([c.r, c.g, c.b], i * 3);
    }
  }

  const indices = new Uint32Array(t.cells * t.cells * 6);
  let k = 0;
  for (let iz = 0; iz < t.cells; iz++) {
    for (let ix = 0; ix < t.cells; ix++) {
      const a = iz * n + ix, b = a + 1, d = a + n, e = d + 1;
      // Counter-clockwise when seen from above (+Y), so the faces point up.
      indices.set([a, d, b, b, d, e], k);
      k += 6;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeVertexNormals();
  return geo;
}
