import * as THREE from 'three';

interface Effect {
  mesh: THREE.Mesh;
  age: number;
  life: number;
  from: number; // start scale
  to: number; // end scale
  rise: number; // m/s upward drift
  opacity: number; // starting opacity
}

/** Short-lived visual effects: explosions, muzzle flashes and smoke. Flat-coloured spheres that grow and fade. */
export class Effects {
  private readonly active: Effect[] = [];
  private readonly sphere = new THREE.IcosahedronGeometry(1, 1);

  constructor(private readonly scene: THREE.Scene) {}

  explosion(p: THREE.Vector3, big: boolean): void {
    const k = big ? 1.6 : 1;
    this.spawn(p, 0xffc04a, 0.35, 0.4 * k, 3.2 * k, 0, 1);
    this.spawn(p, 0xff6a1f, 0.5, 0.3 * k, 2.4 * k, 1, 0.9);
    this.spawn(p, 0x5a544c, 1.8, 1.0 * k, 5.0 * k, 1.5, 0.6);
  }

  destroyed(p: THREE.Vector3): void {
    this.spawn(p, 0xffd27a, 0.6, 1.0, 7, 0, 1);
    this.spawn(p, 0xff5a14, 0.9, 0.8, 5.5, 2, 0.9);
    this.spawn(p, 0x2e2b28, 3.0, 2.0, 9, 2.5, 0.7);
  }

  muzzleFlash(p: THREE.Vector3): void {
    this.spawn(p, 0xfff0a0, 0.08, 0.3, 1.1, 0, 1);
    this.spawn(p, 0x9a958c, 0.8, 0.4, 2.2, 0.8, 0.45);
  }

  smokePuff(p: THREE.Vector3): void {
    this.spawn(p, 0x34312d, 2.5, 0.6, 3.0, 2.2, 0.5);
  }

  update(dt: number): void {
    for (let i = this.active.length - 1; i >= 0; i--) {
      const e = this.active[i];
      e.age += dt;
      const t = e.age / e.life;
      if (t >= 1) {
        this.scene.remove(e.mesh);
        (e.mesh.material as THREE.Material).dispose();
        this.active.splice(i, 1);
        continue;
      }
      const ease = 1 - (1 - t) * (1 - t); // fast start, slow finish
      e.mesh.scale.setScalar(e.from + (e.to - e.from) * ease);
      e.mesh.position.y += e.rise * dt;
      (e.mesh.material as THREE.MeshBasicMaterial).opacity = e.opacity * (1 - t);
    }
  }

  private spawn(p: THREE.Vector3, color: number, life: number, from: number, to: number, rise: number, opacity: number): void {
    const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
    const mesh = new THREE.Mesh(this.sphere, mat);
    mesh.position.copy(p);
    mesh.scale.setScalar(from);
    mesh.renderOrder = 2;
    this.scene.add(mesh);
    this.active.push({ mesh, age: 0, life, from, to, rise, opacity });
  }
}
