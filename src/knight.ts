import * as THREE from 'three/webgpu';
import { painterlyMaterial } from './painterly/material';

/**
 * M1 placeholder knight in T-pose, built from primitives (~1.85 m).
 * ponytail: stand-in to judge how a hero reads under the filter; real Quaternius knight lands in M2.
 */
export function buildKnight() {
  const steel = painterlyMaterial({ color: 0x8d97a6, color2: 0x5d6675, metalness: 0.65, roughness: 0.38, brushScale: 6, brushStrength: 0.25, rim: 0.6, crisp: 1 });
  const dark = painterlyMaterial({ color: 0x3a4250, color2: 0x252b35, metalness: 0.5, roughness: 0.5, brushScale: 6, rim: 0.5, crisp: 1 });
  const cloth = painterlyMaterial({ color: 0x7a2330, color2: 0x4a1420, roughness: 0.9, brushScale: 5, rim: 0.35, crisp: 1, side: THREE.DoubleSide });
  const leather = painterlyMaterial({ color: 0x5a3b26, color2: 0x3a2618, roughness: 0.8, brushScale: 6, rim: 0.3, crisp: 1 });
  const blade = painterlyMaterial({ color: 0xd8e2ee, color2: 0xaab6c6, metalness: 0.9, roughness: 0.2, brushScale: 8, brushStrength: 0.1, rim: 1.2, rimColor: 0xe6f2ff, crisp: 1 });

  const root = new THREE.Group();
  root.name = 'knight';
  const add = (geo: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0, parent: THREE.Object3D = root) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.rotation.set(rx, ry, rz);
    m.castShadow = true;
    m.receiveShadow = true;
    parent.add(m);
    return m;
  };

  // legs + boots
  for (const s of [-1, 1]) {
    add(new THREE.CapsuleGeometry(0.09, 0.62, 4, 10), dark, s * 0.12, 0.52, 0);
    add(new THREE.BoxGeometry(0.15, 0.12, 0.28), leather, s * 0.12, 0.06, 0.04);
    add(new THREE.SphereGeometry(0.075, 10, 8), steel, s * 0.12, 0.5, 0.06); // knee cop
  }
  // tabard + torso
  add(new THREE.CylinderGeometry(0.2, 0.3, 0.55, 12, 1, true), cloth, 0, 0.82, 0);
  add(new THREE.CapsuleGeometry(0.2, 0.32, 4, 12), steel, 0, 1.24, 0);
  add(new THREE.TorusGeometry(0.2, 0.035, 6, 16), leather, 0, 1.02, 0, Math.PI / 2); // belt
  // helmet
  add(new THREE.SphereGeometry(0.15, 16, 12), steel, 0, 1.66, 0);
  add(new THREE.CylinderGeometry(0.15, 0.13, 0.14, 16), steel, 0, 1.58, 0);
  add(new THREE.BoxGeometry(0.2, 0.025, 0.04), dark, 0, 1.63, 0.14); // visor slit
  add(new THREE.ConeGeometry(0.035, 0.28, 6), cloth, 0, 1.86, -0.04, -0.5); // plume
  // arms in T-pose
  for (const s of [-1, 1]) {
    add(new THREE.SphereGeometry(0.13, 14, 10, 0, Math.PI * 2, 0, Math.PI / 2), steel, s * 0.27, 1.43, 0, 0, 0, -s * 0.5); // pauldron
    add(new THREE.CapsuleGeometry(0.065, 0.5, 4, 10), dark, s * 0.55, 1.4, 0, 0, 0, Math.PI / 2);
    add(new THREE.CylinderGeometry(0.075, 0.06, 0.2, 10), steel, s * 0.68, 1.4, 0, 0, 0, Math.PI / 2); // vambrace
    add(new THREE.SphereGeometry(0.06, 10, 8), leather, s * 0.86, 1.4, 0); // gauntlet
  }
  // cape
  const cape = add(new THREE.PlaneGeometry(0.55, 1.1, 1, 6), cloth, 0, 0.98, -0.22, 0.08);
  cape.castShadow = true;

  // sword in right hand, pointing forward
  const sword = new THREE.Group();
  sword.position.set(-0.86, 1.4, 0);
  root.add(sword);
  add(new THREE.CylinderGeometry(0.022, 0.022, 0.2, 8), leather, 0, 0, 0, Math.PI / 2, 0, 0, sword); // grip
  add(new THREE.BoxGeometry(0.26, 0.035, 0.04), steel, 0, 0, 0.11, 0, 0, 0, sword); // cross-guard
  add(new THREE.BoxGeometry(0.06, 0.012, 0.95), blade, 0, 0, 0.6, 0, 0, 0, sword);
  add(new THREE.SphereGeometry(0.03, 8, 6), steel, 0, 0, -0.11, 0, 0, 0, sword); // pommel

  return root;
}
