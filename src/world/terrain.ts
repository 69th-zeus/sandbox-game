import * as THREE from 'three/webgpu';
import {
  attribute, texture, positionWorld, normalWorldGeometry, cameraViewMatrix, vec2, vec3, vec4, mix, max, smoothstep, uniform,
} from 'three/tsl';
import { createNoise2D } from 'simplex-noise';
import { rng, type Field } from './height';
import type { WorldPart } from './index';
import { cloudShade } from './wind';
import { noise } from '../painterly/noise';
import { loadTexture } from '../assets';
import type { N } from '../painterly/types';

/** Outer band (m) that dips below the ground-fog height so the patch border melts into fog. */
const EDGE = 20;
const EDGE_Y = -10;

/** Look-dev knobs (TSL uniforms, live-tweakable). */
export const terrain = {
  /** 0..1, how far each ground set is tinted toward the reel palette (1 = the layer's mean lands on it) */
  grade: uniform(0.85),
  /** height-blend depth between layers: lower = crisper, more ragged edges */
  blend: uniform(0.15),
  /** PBR normal-map strength */
  normal: uniform(1),
};

// Poly Haven 1k sets in public/assets/ground/, measured with sharp: linear mean albedo, AO (arm.r) mean and sd.
// ponytail: hard-coded stats, re-measure if the JPGs change
const SETS = [
  { name: 'leafy_grass', albedo: [0.3198, 0.2357, 0.1061], ao: [0.74, 0.092] },
  { name: 'forest_leaves_02', albedo: [0.2945, 0.1788, 0.057], ao: [0.602, 0.182] },
  { name: 'dirt_floor', albedo: [0.4735, 0.2635, 0.1291], ao: [0.901, 0.043] },
];
const NEAR_M = 3, FAR_M = 11, FAR_ROT = 0.6; // metres per tile; the far scale is rotated (rad) so the two grids never line up

export const smooth01 = (t: number) => {
  t = Math.min(1, Math.max(0, t));
  return t * t * (3 - 2 * t);
};

/**
 * Actual ground surface: field.heightAt plus the edge dip. Anything placed in the outer
 * `EDGE` metres must use this instead of field.heightAt or it floats.
 */
export function groundAt(field: Field, size: number, x: number, z: number) {
  const e = smooth01((Math.max(Math.abs(x), Math.abs(z)) - (size / 2 - EDGE)) / EDGE);
  return field.heightAt(x, z) * (1 - e) + EDGE_Y * e;
}

/** 0..1 winding dirt trails (zero-crossings of a low-frequency noise, ~3 m wide). Trees avoid them. */
export function trails(seed: number) {
  const n = createNoise2D(rng(seed + 101));
  return (x: number, z: number) => 1 - smooth01(Math.abs(n(x * 0.012, z * 0.012)) / 0.03);
}

export async function buildTerrain(scene: THREE.Object3D, field: Field, size: number): Promise<WorldPart> {
  const maps = await Promise.all(SETS.flatMap(({ name }) => [
    loadTexture(`ground/${name}_diffuse.jpg`, true), loadTexture(`ground/${name}_nor_gl.jpg`), loadTexture(`ground/${name}_arm.jpg`),
  ]));

  const seg = Math.round(size / 0.6);
  const geo = new THREE.PlaneGeometry(size, size, seg, seg).rotateX(-Math.PI / 2);
  geo.deleteAttribute('uv');
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) pos.setY(i, groundAt(field, size, pos.getX(i), pos.getZ(i)));
  geo.computeVertexNormals();

  // splat = barycentric weights (grass, forest floor, dirt) of the old colour lerp chain, so they sum to 1;
  // tone = (moss -> olive patch, small brightness mottling)
  const trail = trails(field.seed);
  const patch = createNoise2D(rng(field.seed + 202));
  const nrm = geo.attributes.normal;
  const splat = new Float32Array(pos.count * 3), tone = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const f = 0.75 * smooth01((field.forestAt(x, z) - 0.45) / 0.4); // forest floor under dense canopy
    const slope = 1 - nrm.getY(i);
    const d = Math.max(0.6 * smooth01((slope - 0.12) / 0.2), 0.85 * trail(x, z)); // only steep banks go bare
    splat.set([(1 - f) * (1 - d), f * (1 - d), d], i * 3);
    tone.set([smooth01(patch(x * 0.04, z * 0.04) + 0.5), 0.88 + 0.24 * (patch(x * 0.25 + 50, z * 0.25) * 0.5 + 0.5)], i * 2);
  }
  geo.setAttribute('splat', new THREE.BufferAttribute(splat, 3));
  geo.setAttribute('tone', new THREE.BufferAttribute(tone, 2));

  // vertexColors stays off: the weights are read below, not multiplied into the diffuse
  const mat = new THREE.MeshStandardNodeMaterial();
  const w0: N = attribute('splat', 'vec3'), tn: N = attribute('tone', 'vec2');

  // world-XZ UVs at two scales, picked by ~13 m noise patches (kills visible tiling). 18 fetches + noise + cloudShade = 20.
  const xz: N = positionWorld.xz;
  const c = Math.cos(FAR_ROT), s = Math.sin(FAR_ROT);
  const uvA: N = xz.div(NEAR_M);
  const uvB: N = vec2(xz.x.mul(c).sub(xz.y.mul(s)), xz.x.mul(s).add(xz.y.mul(c))).div(FAR_M);
  const k: N = smoothstep(0.35, 0.65, noise(xz.mul(0.01)).r);
  const two = (t: THREE.Texture): N => mix(texture(t, uvA), texture(t, uvB), k);
  const L = SETS.map((set, i) => {
    const [d, n, a] = maps.slice(i * 3, i * 3 + 3);
    const nA: N = texture(n, uvA).xyz.mul(2).sub(1), nB: N = texture(n, uvB).xyz.mul(2).sub(1);
    const arm: N = two(a);
    return {
      albedo: two(d).rgb as N,
      // the far tangent frame is rotated by FAR_ROT: turn its xy back into the near frame before mixing
      nrm: mix(nA, vec3(nB.x.mul(c).add(nB.y.mul(s)), nB.y.mul(c).sub(nB.x.mul(s)), nB.z), k) as N,
      arm,
      h: arm.r.sub(set.ao[0]).div(set.ao[1]).mul(0.1) as N, // AO as height, centred per layer so weights still decide where
      // relative AO, mean 1: crevices darken, the layer's average stays on palette. Unclamped on purpose: a min(1) drops the
      // near-field mean (forest 0.88) while far mips average to 1, so the ground would brighten with distance.
      ao: arm.r.div(set.ao[0]) as N,
    };
  });

  // height blend: per texel the layer that pokes highest wins, within `blend` of the top
  const a: N[] = [w0.x.add(L[0].h), w0.y.add(L[1].h), w0.z.add(L[2].h)];
  const top: N = max(max(a[0], a[1]), a[2]).sub(terrain.blend);
  const b: N[] = a.map((v) => v.sub(top).max(0));
  const bSum: N = b[0].add(b[1]).add(b[2]); // >= blend > 0
  const blend = (f: (l: (typeof L)[number], i: number) => N): N =>
    f(L[0], 0).mul(b[0]).add(f(L[1], 1).mul(b[1])).add(f(L[2], 2).mul(b[2])).div(bSum);

  // grade: tint each set toward the reel's vivid palette (moss/olive patches, dark-green floor, dirt) so the frame never goes grey-brown
  const ratio = (hex: number, m: number[]) => {
    const p = new THREE.Color(hex); // sRGB hex -> linear
    return vec3(p.r / m[0], p.g / m[1], p.b / m[2]);
  };
  const tints: N[] = [
    mix(ratio(0x6c9c38, SETS[0].albedo), ratio(0x8ea444, SETS[0].albedo), tn.x),
    ratio(0x4a6c2e, SETS[1].albedo),
    ratio(0x7d6e50, SETS[2].albedo),
  ].map((t) => mix(vec3(1), t, terrain.grade));
  mat.colorNode = blend((l, i) => l.albedo.mul(tints[i])).mul(tn.y).mul(cloudShade());

  // tangent frame: T = +X and B = +Z (OpenGL maps, green = +v, v = z), Gram-Schmidt against the geometry normal
  const nG: N = normalWorldGeometry;
  const T: N = vec3(1, 0, 0).sub(nG.mul(nG.x)).normalize();
  const B: N = T.cross(nG);
  const t: N = blend((l) => l.nrm);
  const nW: N = T.mul(t.x).add(B.mul(t.y)).mul(terrain.normal).add(nG.mul(t.z)).normalize();
  mat.normalNode = cameraViewMatrix.mul(vec4(nW, 0)).xyz.normalize();

  mat.roughnessNode = blend((l) => l.arm.g).mul(0.25).add(0.75); // overcast: never shinier than 0.75
  mat.aoNode = blend((l) => l.ao);

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'terrain';
  mesh.receiveShadow = true; // ponytail: no castShadow, the hills are too gentle to matter at this sun angle
  mesh.renderOrder = 1; // draw after trees/grass so early-z skips the expensive terrain shading behind them
  scene.add(mesh);
  return {};
}
