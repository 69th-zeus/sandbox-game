import * as THREE from 'three/webgpu';
import {
  attribute, positionGeometry, positionLocal, cameraPosition, smoothstep, mix, vec3, float, color,
  vec2, sin, vertexStage, normalViewGeometry, uniform,
} from 'three/tsl';
import { rng } from './height';
import { windSway, cloudShade } from './wind';
import { ChunkBuffer } from './lod';
import { painterlyMaterial } from '../painterly/material';
import type { N } from '../painterly/types';

/** Look-dev knobs (TSL uniforms, live-tweakable). */
export const grass = {
  /** tip sway in clump-heights per unit of windSway */
  sway: uniform(0.4),
  /** clumps shrink into their root between these camera distances (m); gone before the 5x5 chunk ring ends (>= 64 m) */
  fadeStart: uniform(48),
  fadeEnd: uniform(62),
};

const BLADES = 11;
const CAPACITY = 40000; // clumps in the 5x5 chunks around the knight (scatter.ts: ~31-34k)

/**
 * One clump: BLADES chunky single-triangle spikes leaning outward, height normalised to 1
 * (instance scale = metres). Normals are a soft dome (mostly up), so a clump shades like one
 * painted blob instead of a dozen flickering blades.
 */
function clumpGeometry(seed: number) {
  const r = rng(seed);
  const pos: number[] = [];
  const nrm: number[] = [];
  const n = new THREE.Vector3();
  for (let i = 0; i < BLADES; i++) {
    const a = (i / BLADES) * Math.PI * 2 + (r() - 0.5) * 0.7;
    const ca = Math.cos(a), sa = Math.sin(a);
    const r0 = 0.03 + r() * 0.06; // base offset from the clump centre
    const lean = 0.1 + r() * 0.25; // outward lean of the tip
    const h = 0.45 + r() * 0.55;
    const w = 0.028 + r() * 0.03; // half base width: thin blades read as real grass, fat ones as toys
    const tri = [
      [ca * r0 + sa * w, 0, sa * r0 - ca * w],
      [ca * r0 - sa * w, 0, sa * r0 + ca * w],
      [ca * (r0 + lean), h, sa * (r0 + lean)],
    ];
    for (const v of tri) {
      pos.push(v[0], v[1], v[2]);
      n.set(v[0] * 1.6, 1, v[2] * 1.6).normalize();
      nrm.push(n.x, n.y, n.z);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  return g;
}

/** Grass clumps of the chunks near the knight, one instanced draw; the world fills the buffer (matrices + roots). */
export function buildGrass(scene: THREE.Object3D) {
  const geo = clumpGeometry(17); // ponytail: one clump shape for every seed
  const roots = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY * 4), 4); // xyz root, w height (m)
  geo.setAttribute('aRoot', roots);

  const mat = painterlyMaterial({ color: 0x334028, brushStrength: 0, rim: 0, roughness: 0.95, side: THREE.DoubleSide }); // rim 0: dome normals + rim = frosted grass
  const aRoot: N = attribute('aRoot', 'vec4');
  const root: N = aRoot.xyz;
  const h: N = positionGeometry.y; // 0 at the root, 1 at the tallest tip

  // colour, all per-vertex: dull green roots -> yellow-olive tips, per-clump hue, darker at the base (fake AO)
  // per-clump hue from the root, not the instance index: indices reshuffle whenever the chunk buffer is rebuilt
  const rnd: N = sin(root.xz.dot(vec2(12.9898, 78.233))).mul(43758.5453).fract();
  const base = mix(color(0x34521f), color(0x456a26), rnd);
  const tip = mix(color(0x9cbd4a), color(0xc2c65a), rnd);
  mat.colorNode = (vertexStage((mix as N)(base, tip, h.pow(1.4)).mul(h.mul(0.55).add(0.45))) as N).mul(cloudShade());
  // dome normals as authored: no brush noise, no back-face flip (DoubleSide would darken the far side of each blade)
  mat.normalNode = normalViewGeometry;

  // vertex: collapse far clumps into their root (saves fill), then sway tips by height^2
  const fade: N = float(1).sub(smoothstep(grass.fadeStart, grass.fadeEnd, (cameraPosition as N).xz.distance(root.xz)));
  const sway: N = windSway(root.xz).mul(h.mul(h).mul(aRoot.w).mul(grass.sway).mul(fade));
  mat.positionNode = root.add(positionLocal.sub(root).mul(fade)).add(vec3(sway.x, 0, sway.y));

  const mesh = new THREE.InstancedMesh(geo, mat, CAPACITY);
  mesh.count = 0;
  mesh.frustumCulled = false; // spans the chunks around the knight and is displaced in the vertex shader
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.name = 'grass';
  scene.add(mesh);
  return new ChunkBuffer([mesh.instanceMatrix, roots], (n) => (mesh.count = n));
}
