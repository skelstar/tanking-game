import * as THREE from 'three';
import type { MapDef } from '../sim/map';
import type { TankState } from '../sim/tank';

const CAM_DISTANCE = 14;
const CAM_LOOK_HEIGHT = 2.2;

export class GameRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(65, 1, 0.1, 1000);
  private readonly sun: THREE.DirectionalLight;
  private readonly tankMeshes = new Map<number, TankMesh>();

  constructor(container: HTMLElement, map: MapDef) {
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
      new THREE.PlaneGeometry(map.size, map.size),
      new THREE.MeshLambertMaterial({ map: checkerTexture(map.size / 8) }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.scene.add(ground);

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
        m.position.set(o.x, o.hy, o.z);
      } else {
        m = new THREE.Mesh(rockGeo, rockMat);
        m.scale.set(o.radius, o.hy * 2, o.radius);
        m.position.set(o.x, o.hy, o.z);
      }
      m.castShadow = m.receiveShadow = true;
      this.scene.add(m);
    }
  }

  /** Render one frame. `tanks` are interpolated states. The camera orbits `followId`. */
  render(tanks: TankState[], followId: number, camYaw: number, camPitch: number): void {
    const seen = new Set<number>();
    for (const t of tanks) {
      seen.add(t.id);
      let mesh = this.tankMeshes.get(t.id);
      if (!mesh) {
        mesh = new TankMesh(t.id === followId ? 0x4f7a3a : 0x8a5a3a);
        this.tankMeshes.set(t.id, mesh);
        this.scene.add(mesh.root);
      }
      mesh.update(t);
    }
    for (const [id, mesh] of this.tankMeshes) {
      if (!seen.has(id)) {
        this.scene.remove(mesh.root);
        this.tankMeshes.delete(id);
      }
    }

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
      this.camera.position.y = Math.max(this.camera.position.y, 0.5);
      this.camera.lookAt(look);

      // Keep the shadow frustum centred on the player.
      this.sun.position.set(target.x + 40, 80, target.z + 25);
      this.sun.target.position.set(target.x, 0, target.z);
    }

    this.renderer.render(this.scene, this.camera);
  }
}

class TankMesh {
  readonly root = new THREE.Group();
  private readonly turret = new THREE.Group();

  constructor(color: number) {
    const body = new THREE.MeshLambertMaterial({ color });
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

    const turretBase = new THREE.Mesh(new THREE.CylinderGeometry(1.0, 1.15, 0.7, 10), body);
    turretBase.position.y = 0.35;
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 3.6, 8), dark);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.4, 2.5);
    this.turret.add(turretBase, barrel);
    this.turret.position.y = 0.55;

    this.root.add(hull, glacis, trackL, trackR, this.turret);
    this.root.traverse((o) => {
      if (o instanceof THREE.Mesh) o.castShadow = o.receiveShadow = true;
    });
  }

  update(s: TankState): void {
    this.root.position.set(s.x, s.y, s.z);
    this.root.rotation.y = s.yaw;
    this.turret.rotation.y = s.turretYaw;
  }
}

function checkerTexture(repeat: number): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  g.fillStyle = '#6f8f4e';
  g.fillRect(0, 0, 64, 64);
  g.fillStyle = '#668748';
  g.fillRect(0, 0, 32, 32);
  g.fillRect(32, 32, 32, 32);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  tex.magFilter = THREE.NearestFilter;
  tex.anisotropy = 8;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
