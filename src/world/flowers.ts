import * as THREE from 'three/webgpu';
import {
  attribute, positionGeometry, positionLocal, vec3, vec4, mrt, sin, step, time, vertexStage, uniform,
} from 'three/tsl';
import { windSway } from './wind';
import { ChunkBuffer } from './lod';
import { painterlyMaterial } from '../painterly/material';
import type { N } from '../painterly/types';

/** Look-dev knobs (TSL uniforms, live-tweakable). */
export const flowers = {
  glow: uniform(0.6),
  pulseSpeed: uniform(1.3),
  /** head sway in metres per unit of windSway */
  sway: uniform(0.1),
};

const STEM_H = 0.5; // metres at instance scale 1; heads must clear grass tips (~0.45 m typical, 0.84 m max)
const CAPACITY = 5000; // flowers in the 7x7 chunks around the knight (scatter.ts: ~3.7k)

/**
 * One flower: 3-sided stem + 6 faceted kite petals (raised centre ridge) cupped upward + a small bud.
 * Vertex colour carries deep blue -> cyan/white edges; aGlow = emissive weight (0 on the stem).
 */
function flowerGeometry() {
  const pos: number[] = [];
  const col: number[] = [];
  const glow: number[] = [];
  const c = new THREE.Color();
  const tri = (a: number[], b: number[], d: number[], ca: number, cb: number, cd: number, ga: number, gb: number, gd: number) => {
    pos.push(...a, ...b, ...d);
    for (const [hex, g] of [[ca, ga], [cb, gb], [cd, gd]]) {
      c.setHex(hex);
      col.push(c.r, c.g, c.b);
      glow.push(g);
    }
  };

  // stem
  const STEM = 0x2b4a2c;
  for (let i = 0; i < 3; i++) {
    const a0 = (i / 3) * Math.PI * 2, a1 = ((i + 1) / 3) * Math.PI * 2;
    const b0 = [Math.cos(a0) * 0.009, 0, Math.sin(a0) * 0.009], b1 = [Math.cos(a1) * 0.009, 0, Math.sin(a1) * 0.009];
    const t0 = [Math.cos(a0) * 0.006, STEM_H, Math.sin(a0) * 0.006], t1 = [Math.cos(a1) * 0.006, STEM_H, Math.sin(a1) * 0.006];
    tri(b0, b1, t1, STEM, STEM, STEM, 0, 0, 0);
    tri(b0, t1, t0, STEM, STEM, STEM, 0, 0, 0);
  }

  // petals
  const centre = new THREE.Vector3(0, STEM_H, 0);
  const L = 0.12, W = 0.05, RIDGE = 0.018, TILT = 0.55;
  const DEEP = 0x0a1c9a, RIDGEC = 0x1f4fff, EDGE = 0x2f8dff, TIP = 0x74c8ff; // keep tips off white: Neutral tonemap bleaches bright emissive to white
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    const d = new THREE.Vector3(Math.cos(a) * Math.cos(TILT), Math.sin(TILT), Math.sin(a) * Math.cos(TILT));
    const s = new THREE.Vector3(-Math.sin(a), 0, Math.cos(a));
    const u = new THREE.Vector3().crossVectors(s, d); // petal "up"
    const at = (k: number) => centre.clone().addScaledVector(d, k);
    const B = at(0.008), T = at(L);
    const Lft = at(0.45 * L).addScaledVector(s, -W), Rgt = at(0.45 * L).addScaledVector(s, W), M = at(0.45 * L).addScaledVector(u, RIDGE);
    const v = (p: THREE.Vector3) => [p.x, p.y, p.z];
    tri(v(B), v(M), v(Lft), DEEP, RIDGEC, EDGE, 0.8, 0.8, 0.75);
    tri(v(B), v(Rgt), v(M), DEEP, EDGE, RIDGEC, 0.8, 0.75, 0.8);
    tri(v(Lft), v(M), v(T), EDGE, RIDGEC, TIP, 0.75, 0.8, 0.9);
    tri(v(M), v(Rgt), v(T), RIDGEC, EDGE, TIP, 0.8, 0.75, 0.9);
  }

  // bud: 4-sided pyramid
  const BUD = 0x9fe2ff, top = [0, STEM_H + 0.04, 0];
  for (let i = 0; i < 4; i++) {
    const a0 = (i / 4) * Math.PI * 2, a1 = ((i + 1) / 4) * Math.PI * 2;
    tri([Math.cos(a0) * 0.02, STEM_H + 0.005, Math.sin(a0) * 0.02], [Math.cos(a1) * 0.02, STEM_H + 0.005, Math.sin(a1) * 0.02], top, 0x6fdcff, 0x6fdcff, BUD, 1, 1, 1.2);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('aGlow', new THREE.Float32BufferAttribute(glow, 1));
  g.computeVertexNormals(); // non-indexed -> face normals; shading uses flat derivatives anyway
  return g;
}

/** Blue flowers of the loaded chunks, one instanced draw; the world fills the matrices (scatter.ts places them). */
export function buildFlowers(scene: THREE.Object3D) {
  const mat = painterlyMaterial({
    color: 0xffffff, color2: 0xc8d8ff, jitter: 0.35, vertexColors: true,
    brushStrength: 0, roughness: 0.18, metalness: 0.1,
    rim: 0.15, rimColor: 0x8fd0ff, flatShading: true, side: THREE.DoubleSide,
  });
  const glow: N = attribute('aGlow', 'float');
  const vcol: N = attribute('color', 'vec3');
  // per-flower pulse 0.45..1, phase per instance (aPhase: indices reshuffle when the chunk buffer is rebuilt); never drops out:
  // flowers are the scene's only vivid colour
  const pulse: N = vertexStage(sin(time.mul(flowers.pulseSpeed).add(attribute('aPhase', 'float').mul(6.2832))).mul(0.275).add(0.725));
  mat.emissiveNode = (mat.emissiveNode as N).add(vcol.mul(glow).mul(pulse).mul(flowers.glow));
  // selective bloom on petals only (painterly's bloom:1 would also bloom the stems)
  mat.mrtNode = mrt({ mask: vec4(step(0.01, glow).mul(0.5), 0, 0, 1) });

  const hn: N = positionGeometry.y.div(STEM_H).clamp(0, 1.2);
  const sway: N = windSway(positionLocal.xz).mul(hn.mul(hn).mul(flowers.sway));
  mat.positionNode = positionLocal.add(vec3(sway.x, 0, sway.y));

  const geo = flowerGeometry();
  const phase = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY), 1);
  geo.setAttribute('aPhase', phase);
  const mesh = new THREE.InstancedMesh(geo, mat, CAPACITY);
  mesh.count = 0;
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.name = 'flowers';
  scene.add(mesh);
  return new ChunkBuffer([mesh.instanceMatrix, phase], (n) => (mesh.count = n));
}
