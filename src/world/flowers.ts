import * as THREE from 'three/webgpu';
import {
  attribute, positionGeometry, positionLocal, vec3, vec4, mrt, sin, step, time, hash, instanceIndex, vertexStage, uniform,
} from 'three/tsl';
import { hash2, rng, type Field } from './height';
import type { WorldPart } from './index';
import { windSway } from './wind';
import { groundAt } from './terrain';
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
const MAX_FLOWERS = 3000;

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

export function buildFlowers(scene: THREE.Object3D, field: Field, size: number): WorldPart {
  const seed = field.seed;
  const half = size / 2;
  const r = rng(seed + 101);
  const spots: [number, number][] = [];

  // hero patch: 3-12 m from the knight on the +x/+z side (the default camera side), clumped in 2 m blobs
  for (let x = -3; x <= 13; x += 0.35) {
    for (let z = -3; z <= 13; z += 0.35) {
      const px = x + (r() - 0.5) * 0.35, pz = z + (r() - 0.5) * 0.35;
      const d = Math.hypot(px, pz), ang = Math.atan2(pz, px);
      const ring = THREE.MathUtils.smoothstep(d, 3, 4) * (1 - THREE.MathUtils.smoothstep(d, 10, 12));
      const wedge = THREE.MathUtils.smoothstep(ang, -0.45, -0.1) * (1 - THREE.MathUtils.smoothstep(ang, 1.65, 2.0));
      const blob = hash2(Math.floor(px / 2), Math.floor(pz / 2), seed + 102);
      if (r() < ring * wedge * (0.06 + 0.3 * blob)) spots.push([px, pz]); // sparse: seen edge-on past a crest, dense patches stack into one glowing stripe
    }
  }

  // field patches from flowersAt: jittered cells, each kept cell grows a small cluster of 1-3
  const CELL = 1.6;
  const cells = Math.floor(size / CELL);
  for (let i = 0; i < cells && spots.length < MAX_FLOWERS; i++) {
    for (let j = 0; j < cells && spots.length < MAX_FLOWERS; j++) {
      const x = -half + (i + hash2(i, j, seed + 103)) * CELL;
      const z = -half + (j + hash2(i, j, seed + 104)) * CELL;
      const p = field.flowersAt(x, z);
      if (hash2(i, j, seed + 105) > p * p * 0.5) continue;
      const k = 1 + Math.floor(r() * 3);
      for (let n = 0; n < k; n++) spots.push([x + (r() - 0.5) * 0.7, z + (r() - 0.5) * 0.7]);
      // ponytail: hitting MAX_FLOWERS stops the scan early (the +x edge of the patch goes bare); seeds 1/2/7 land ~2.1-2.2k so it never triggers yet
    }
  }
  const count = Math.min(spots.length, MAX_FLOWERS);

  const mat = painterlyMaterial({
    color: 0xffffff, color2: 0xc8d8ff, jitter: 0.35, vertexColors: true,
    brushStrength: 0, roughness: 0.18, metalness: 0.1,
    rim: 0.15, rimColor: 0x8fd0ff, flatShading: true, side: THREE.DoubleSide,
  });
  const glow: N = attribute('aGlow', 'float');
  const vcol: N = attribute('color', 'vec3');
  // per-flower pulse 0.45..1, phase from the instance index (never drops out: flowers are the scene's only vivid colour)
  const pulse: N = vertexStage(sin(time.mul(flowers.pulseSpeed).add(hash(instanceIndex).mul(6.2832))).mul(0.275).add(0.725));
  mat.emissiveNode = (mat.emissiveNode as N).add(vcol.mul(glow).mul(pulse).mul(flowers.glow));
  // selective bloom on petals only (painterly's bloom:1 would also bloom the stems)
  mat.mrtNode = mrt({ mask: vec4(step(0.01, glow).mul(0.5), 0, 0, 1) });

  const hn: N = positionGeometry.y.div(STEM_H).clamp(0, 1.2);
  const sway: N = windSway(positionLocal.xz).mul(hn.mul(hn).mul(flowers.sway));
  mat.positionNode = positionLocal.add(vec3(sway.x, 0, sway.y));

  const mesh = new THREE.InstancedMesh(flowerGeometry(), mat, count);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const e = new THREE.Euler();
  const sc = new THREE.Vector3();
  const p = new THREE.Vector3();
  for (let k = 0; k < count; k++) {
    const [x, z] = spots[k];
    e.set((r() - 0.5) * 0.25, r() * Math.PI * 2, (r() - 0.5) * 0.25);
    const s = 1.15 + r() * 0.55; // heads at 0.55-0.85 m: clear the grass tips or they read as blue speckle haze
    m.compose(p.set(x, groundAt(field, size, x, z) - 0.02, z), q.setFromEuler(e), sc.set(s, s, s));
    mesh.setMatrixAt(k, m);
  }
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.name = 'flowers';
  scene.add(mesh);
  return {};
}
