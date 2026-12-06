import * as THREE from 'three/webgpu';
import { createNoise2D } from 'simplex-noise';
import { rng, type Field } from './height';
import type { WorldPart } from './index';
import { painterlyMaterial } from '../painterly/material';

/** Outer band (m) that dips below the ground-fog height so the patch border melts into fog. */
const EDGE = 20;
const EDGE_Y = -10;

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

export function buildTerrain(scene: THREE.Scene, field: Field, size: number): WorldPart {
  const seg = Math.round(size / 0.6);
  const geo = new THREE.PlaneGeometry(size, size, seg, seg).rotateX(-Math.PI / 2);
  geo.deleteAttribute('uv');
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) pos.setY(i, groundAt(field, size, pos.getX(i), pos.getZ(i)));
  geo.computeVertexNormals();

  // dull foggy palette (sRGB hex -> linear by Color)
  const moss = new THREE.Color(0x6c9c38), olive = new THREE.Color(0x8ea444);
  const floor = new THREE.Color(0x4a6c2e), dirt = new THREE.Color(0x7d6e50);
  const trail = trails(field.seed);
  const patch = createNoise2D(rng(field.seed + 202));
  const nrm = geo.attributes.normal;
  const col = new Float32Array(pos.count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    c.copy(moss).lerp(olive, smooth01(patch(x * 0.04, z * 0.04) + 0.5));
    c.lerp(floor, 0.75 * smooth01((field.forestAt(x, z) - 0.45) / 0.4)); // darker under dense canopy
    const slope = 1 - nrm.getY(i);
    c.lerp(dirt, Math.max(0.6 * smooth01((slope - 0.12) / 0.2), 0.85 * trail(x, z))); // only steep banks go bare
    c.multiplyScalar(0.88 + 0.24 * (patch(x * 0.25 + 50, z * 0.25) * 0.5 + 0.5)); // small mottling
    col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));

  // NodeMaterial multiplies colorNode by vertex colour, so keep the base near white.
  const mat = painterlyMaterial({
    color: 0xffffff, color2: 0xe3ecb8, jitter: 0.6, brushScale: 0.5, brushStrength: 0.35,
    rim: 0, roughness: 0.8, vertexColors: true,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'terrain';
  mesh.receiveShadow = true; // ponytail: no castShadow, the hills are too gentle to matter at this sun angle
  mesh.renderOrder = 1; // draw after trees/grass so early-z skips the expensive painterly shading behind them
  scene.add(mesh);
  return {};
}
