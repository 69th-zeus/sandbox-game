import * as THREE from 'three/webgpu';
import { positionLocal, positionGeometry, vec3 } from 'three/tsl';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { createNoise3D } from 'simplex-noise';
import { rng, hash2, type Field } from './height';
import { groundAt, trails, smooth01 } from './terrain';
import { windSway } from './wind';
import { painterlyMaterial } from '../painterly/material';
import type { WorldPart } from './index';
import type { Collider } from '../game/controller';
import type { N } from '../painterly/types';

type Rand = () => number;
type Noise3 = (x: number, y: number, z: number) => number;
interface Variant { trunk: THREE.BufferGeometry; leaves: THREE.BufferGeometry; conifer: boolean }

const CLEARING = 9; // m, canopy-free radius around the knight (the default camera sits ~8 m out)
const CELL = 4.5; // scatter grid
const SWAY_REF = 9; // m, height at which sway reaches `SWAY_AMP`
const SWAY_AMP = 0.45; // m per unit of windSway

const _v = new THREE.Vector3();

/** Position-only + welded: parts merge cleanly and noise displacement stays crack-free. */
function weld(g: THREE.BufferGeometry) {
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  return mergeVertices(g);
}

function mapVerts(g: THREE.BufferGeometry, f: (v: THREE.Vector3) => void) {
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    f(_v.fromBufferAttribute(p, i));
    p.setXYZ(i, _v.x, _v.y, _v.z);
  }
  return g;
}

/** Grey vertex colour (baked AO). Multiplied by the per-instance colour in NodeMaterial. */
function setGray(g: THREE.BufferGeometry, f: (v: THREE.Vector3) => number) {
  const p = g.attributes.position, c = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) c.fill(f(_v.fromBufferAttribute(p, i)), i * 3, i * 3 + 3);
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

function finish(parts: THREE.BufferGeometry[]) {
  const g = mergeGeometries(parts);
  g.computeVertexNormals();
  return g;
}

/** Big noisy icosahedron leaf clump centred at (x, y, z), darker underneath. */
function clump(n: Noise3, r: number, x: number, y: number, z: number, lo: number, hi: number) {
  const g = weld(new THREE.IcosahedronGeometry(r, 1));
  mapVerts(g, (v) => { v.multiplyScalar(1 + 0.28 * n(v.x * 0.8 + x * 3, v.y * 0.8 + y * 3, v.z * 0.8 + z * 3)); v.y *= 0.8; });
  setGray(g, (v) => (0.62 + 0.38 * smooth01(v.y / r * 0.6 + 0.5)) * (0.7 + 0.3 * smooth01((v.y + y - lo) / (hi - lo))));
  return g.translate(x, y, z);
}

/** Slightly bent, tapered trunk with a root flare, base at y = 0. */
function trunk(n: Noise3, h: number, rTop: number, rBot: number, bx: number, bz: number, radial: number) {
  const g = weld(new THREE.CylinderGeometry(rTop, rBot, h, radial, 5, true)).translate(0, h / 2, 0);
  return mapVerts(g, (v) => {
    const t = v.y / h, flare = 1 + 0.6 * (1 - t) ** 4;
    const wob = 1 + 0.12 * n(v.x * 2, v.y * 0.7, v.z * 2);
    v.x = v.x * flare * wob + bx * t * t;
    v.z = v.z * flare * wob + bz * t * t;
  });
}

function broadleaf(r: Rand, n: Noise3, trunkH: number, spread: number): Variant {
  const bx = (r() - 0.5) * 1.4, bz = (r() - 0.5) * 1.4;
  const lo = trunkH - 1, hi = trunkH + 3.5;
  const leaves = [clump(n, 1.8 + r() * 0.4, bx, trunkH + 1.3, bz, lo, hi)];
  const count = 3 + Math.floor(r() * 4); // + crown = 4..7
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2 + r() * 0.8, d = spread * (0.75 + r() * 0.45);
    leaves.push(clump(n, 1.1 + r() * 0.5, bx + Math.cos(a) * d, trunkH + 0.3 + r() * 1.4, bz + Math.sin(a) * d, lo, hi));
  }
  return { trunk: finish([trunk(n, trunkH + 0.8, 0.16, 0.34, bx, bz, 7)]), leaves: finish(leaves), conifer: false };
}

function conifer(r: Rand, n: Noise3, height: number, tiers: number): Variant {
  const leaves: THREE.BufferGeometry[] = [];
  for (let i = 0; i < tiers; i++) {
    const t = i / (tiers - 1);
    const R = (2.3 - 1.5 * t) * (0.9 + 0.2 * r()), h = R * 1.5;
    const y0 = 1.1 + t * (height - 1.1 - h);
    const g = weld(new THREE.ConeGeometry(R, h, 8, 2)).rotateY(r() * Math.PI);
    mapVerts(g, (v) => {
      const k = 1 + 0.22 * n(v.x * 0.9 + i * 7, v.y * 0.9, v.z * 0.9);
      v.x *= k; v.z *= k;
      v.y -= 0.12 * R * (1 - (v.y / h + 0.5)); // droop the skirt
    });
    setGray(g, (v) => (0.55 + 0.45 * smooth01(v.y / h + 0.5)) * (0.72 + 0.28 * t));
    leaves.push(g.translate(0, y0 + h / 2, 0));
  }
  return { trunk: finish([trunk(n, height * 0.7, 0.06, 0.24, 0, 0, 6)]), leaves: finish(leaves), conifer: true };
}

/**
 * Wind bend shared by trunk and leaf materials, so canopies never detach from trunks.
 * positionLocal is already instance-transformed here (InstanceNode runs before positionNode),
 * i.e. world space because the meshes sit at the origin; positionGeometry is the raw vertex.
 * Weight grows with height^2, so trunks barely move.
 */
function swayPosition(): N {
  const h = positionGeometry.y.div(SWAY_REF).clamp(0, 1.5);
  const s = windSway(positionLocal.xz).mul(h.mul(h).mul(SWAY_AMP));
  return positionLocal.add(vec3(s.x, 0, s.y));
}

export function buildTrees(scene: THREE.Scene, field: Field, size: number): WorldPart {
  const seed = field.seed;
  const r = rng(seed + 7);
  const n = createNoise3D(r);
  const variants = [
    broadleaf(r, n, 4.2 + r() * 0.8, 1.3), // tall
    broadleaf(r, n, 2.8 + r() * 0.5, 1.8), // round, wide
    conifer(r, n, 8 + r() * 1.5, 5),
    conifer(r, n, 6 + r() * 1, 4),
  ];

  const leafMat = painterlyMaterial({
    color: 0xffffff, color2: 0xe6f0a6, jitter: 0.55, brushScale: 0.9, brushStrength: 0.55,
    rim: 0.3, rimColor: 0xd8ecff, roughness: 0.55, vertexColors: true,
  });
  const barkMat = painterlyMaterial({
    color: 0xffffff, color2: 0xb9b2a6, jitter: 0.5, brushScale: 2.5, brushStrength: 0.35, rim: 0.2,
  });
  leafMat.positionNode = swayPosition();
  barkMat.positionNode = swayPosition();

  // --- scatter: hash2-seeded jittered grid, accepted by forest density, clearing, trails, slope
  const trail = trails(seed);
  // horizontal crown radius per variant: the clearing must keep canopies, not just trunks, off the camera
  const reach = variants.map(({ leaves: { attributes: { position: lp } } }) => {
    let m = 0;
    for (let i = 0; i < lp.count; i++) m = Math.max(m, Math.hypot(lp.getX(i), lp.getZ(i)));
    return m;
  });
  const half = size / 2 - 8; // trees past size/2-20 sink into the edge dip with groundAt
  const g = Math.floor(half / CELL);
  const slots = variants.map(() => ({ m: [] as THREE.Matrix4[], leaf: [] as THREE.Color[], bark: [] as THREE.Color[] }));
  const colliders: Collider[] = [];
  const trunkR = variants.map((v) => (v.conifer ? 0.24 : 0.34) * 1.15); // base radius incl. part of the root flare
  const q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), sc = new THREE.Vector3();
  for (let gx = -g; gx < g; gx++) {
    for (let gz = -g; gz < g; gz++) {
      const cr = rng(Math.floor(hash2(gx, gz, seed + 11) * 4294967296));
      const x = (gx + 0.1 + 0.8 * cr()) * CELL, z = (gz + 0.1 + 0.8 * cr()) * CELL;
      const f = field.forestAt(x, z);
      // conifers favour dense forest, broadleaf the glade edges
      const vi = (cr() < 0.75 * smooth01((f - 0.4) / 0.4) ? 2 : 0) + (cr() < 0.5 ? 0 : 1);
      const s = 0.8 + 0.7 * cr();
      const crownGap = Math.hypot(x, z) - reach[vi] * s - CLEARING;
      const keep = smooth01((f - 0.35) / 0.35) * smooth01(crownGap / 6) * (1 - trail(x, z));
      if (cr() >= keep) continue;
      const dx = field.heightAt(x + 1, z) - field.heightAt(x - 1, z), dz = field.heightAt(x, z + 1) - field.heightAt(x, z - 1);
      if (Math.hypot(dx, dz) / 2 > 0.45) continue;

      p.set(x, groundAt(field, size, x, z) - 0.3 * s, z);
      q.setFromEuler(e.set((cr() - 0.5) * 0.08, cr() * Math.PI * 2, (cr() - 0.5) * 0.08));
      sc.set(s, s * (0.9 + 0.2 * cr()), s);
      const slot = slots[vi];
      slot.m.push(new THREE.Matrix4().compose(p, q, sc));
      colliders.push({ x, z, r: trunkR[vi] * s });
      slot.leaf.push(variants[vi].conifer
        ? new THREE.Color().setHSL(0.32 + 0.08 * cr(), 0.34 + 0.14 * cr(), 0.27 + 0.08 * cr(), THREE.SRGBColorSpace)
        : new THREE.Color().setHSL(0.21 + 0.08 * cr(), 0.42 + 0.16 * cr(), 0.36 + 0.1 * cr(), THREE.SRGBColorSpace));
      slot.bark.push(new THREE.Color().setHSL(0.07 + 0.03 * cr(), 0.18 + 0.1 * cr(), 0.27 + 0.08 * cr(), THREE.SRGBColorSpace));
    }
  }

  const add = (geo: THREE.BufferGeometry, mat: THREE.Material, m: THREE.Matrix4[], cols: THREE.Color[], name: string) => {
    if (m.length === 0) return;
    const mesh = new THREE.InstancedMesh(geo, mat, m.length);
    for (let i = 0; i < m.length; i++) { mesh.setMatrixAt(i, m[i]); mesh.setColorAt(i, cols[i]); }
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.name = name;
    scene.add(mesh);
  };
  variants.forEach((v, i) => {
    add(v.trunk, barkMat, slots[i].m, slots[i].bark, `trunks${i}`);
    add(v.leaves, leafMat, slots[i].m, slots[i].leaf, `leaves${i}`);
  });

  // --- mossy rocks: one InstancedMesh
  const rock = weld(new THREE.IcosahedronGeometry(1, 1));
  mapVerts(rock, (v) => { v.multiplyScalar(1 + 0.3 * n(v.x * 1.3 + 40, v.y * 1.3, v.z * 1.3)); v.y *= 0.6; });
  rock.computeVertexNormals();
  const grey = new THREE.Color(0x8a8c84), moss = new THREE.Color(0x6d8a3a), rc = new THREE.Color();
  const rn = rock.attributes.normal, rcol = new Float32Array(rn.count * 3);
  for (let i = 0; i < rn.count; i++) rc.copy(grey).lerp(moss, smooth01((rn.getY(i) - 0.3) / 0.4)).toArray(rcol, i * 3);
  rock.setAttribute('color', new THREE.BufferAttribute(rcol, 3));
  const rockMat = painterlyMaterial({
    color: 0xffffff, color2: 0xbfc2b4, jitter: 0.5, brushScale: 2, brushStrength: 0.3, rim: 0.2,
    roughness: 0.95, vertexColors: true, flatShading: true,
  });
  const rr = rng(seed + 31), rm: THREE.Matrix4[] = [], rcs: THREE.Color[] = [];
  const inner = size / 2 - 20;
  while (rm.length < 60) {
    const x = (rr() * 2 - 1) * inner, z = (rr() * 2 - 1) * inner;
    if (Math.hypot(x, z) < 5) continue;
    const s = 0.3 + 1.2 * rr() ** 2;
    sc.set(s * (1 + 0.4 * rr()), s * (0.7 + 0.5 * rr()), s * (1 + 0.4 * rr()));
    // centre at the lowest ground under the footprint: about half-buried, and never hanging over a downhill side
    const rad = Math.max(sc.x, sc.z);
    let y = field.heightAt(x, z);
    for (let a = 0; a < 8; a++) y = Math.min(y, field.heightAt(x + rad * Math.cos(a * Math.PI / 4), z + rad * Math.sin(a * Math.PI / 4)));
    p.set(x, y, z);
    q.setFromEuler(e.set(0, rr() * Math.PI * 2, 0));
    rm.push(new THREE.Matrix4().compose(p, q, sc));
    if (rad > 0.5) colliders.push({ x, z, r: rad * 0.75 }); // small rocks are stepped over
    rcs.push(new THREE.Color().setScalar(0.8 + 0.35 * rr()));
  }
  add(rock, rockMat, rm, rcs, 'rocks');

  return { colliders };
}
