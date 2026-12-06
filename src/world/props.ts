import * as THREE from 'three/webgpu';
import { rng, type Field } from './height';
import { groundAt, trails, smooth01 } from './terrain';
import { InstancedLOD } from './lod';
import { swayPosition } from './trees';
import { loadGLTF } from '../assets';
import { painterlyFromLoaded } from '../painterly/material';
import type { WorldPart } from './index';
import type { Collider } from '../game/controller';

/** One prop variant (LOD0 + LOD1 sharing a material) and the instances scattered for it. */
interface Variant {
  lod0: THREE.BufferGeometry;
  lod1: THREE.BufferGeometry;
  material: THREE.MeshStandardNodeMaterial;
  /** LOD0 bbox size, model metres */
  size: THREE.Vector3;
  m: THREE.Matrix4[];
  c: THREE.Color[];
}

/**
 * Poly Haven file: meshes plus "<name>_LOD1" twins, one shared material, y = 0 is the ground line.
 * Node transforms are baked into geometry copies; each variant is recentred in x/z on its LOD0 bbox.
 */
async function loadSet(file: string, rim: number): Promise<Variant[]> {
  const gltf = await loadGLTF(`props/${file}.glb`);
  gltf.scene.updateMatrixWorld(true);
  const meshes = new Map<string, THREE.Mesh>();
  gltf.scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.set(o.name, o as THREE.Mesh); });
  const bake = (mesh: THREE.Mesh) => mesh.geometry.clone().applyMatrix4(mesh.matrixWorld);
  const material = painterlyFromLoaded(meshes.values().next().value!.material as THREE.Material, { rim });
  // Poly Haven ships doubleSided: true; the rocks/stump/log are closed (the stump is open only below ground), so cull
  // back faces: half the raster and no double-sided shadow acne. Alpha-tested ferns keep DoubleSide.
  if (!material.alphaTest) material.side = THREE.FrontSide;
  const out: Variant[] = [];
  for (const [name, mesh] of meshes) {
    if (name.endsWith('_LOD1')) continue;
    const twin = meshes.get(`${name}_LOD1`);
    if (!twin) throw new Error(`${file}.glb: ${name} has no _LOD1`);
    const lod0 = bake(mesh), lod1 = bake(twin);
    lod0.computeBoundingBox();
    const c = lod0.boundingBox!.getCenter(new THREE.Vector3());
    lod0.translate(-c.x, 0, -c.z);
    lod1.translate(-c.x, 0, -c.z);
    out.push({ lod0, lod1, material, size: lod0.boundingBox!.getSize(new THREE.Vector3()), m: [], c: [] });
  }
  return out;
}

export async function buildProps(scene: THREE.Object3D, field: Field, size: number, avoid: Collider[]): Promise<WorldPart & { colliders: Collider[] }> {
  const [rocks1, rocks2, stumps, logs, ferns] = await Promise.all([
    loadSet('rock_moss_set_01', 0.15), loadSet('rock_moss_set_02', 0.15),
    loadSet('tree_stump_01', 0.15), loadSet('dead_tree_trunk', 0.15), loadSet('fern_02', 0.1),
  ]);
  const rocks = [...rocks1, ...rocks2];
  ferns[0].material.positionNode = swayPosition(0.4, 0.08); // one material for all ferns; raw fern height ~0.2-0.4 m

  const r = rng(field.seed + 31);
  const trail = trails(field.seed);
  const inner = size / 2 - 20; // inside the terrain edge dip
  const colliders: Collider[] = [];
  const blockers = [...avoid]; // tree trunks + solid props placed so far
  const ground = (x: number, z: number) => groundAt(field, size, x, z);
  /** lowest ground under a footprint: props sit half-buried on slopes instead of hanging over the downhill side */
  const lowest = (x: number, z: number, rad: number) => {
    let y = ground(x, z);
    for (let a = 0; a < 8; a++) y = Math.min(y, ground(x + rad * Math.cos(a * Math.PI / 4), z + rad * Math.sin(a * Math.PI / 4)));
    return y;
  };
  // ponytail: linear scan over ~500 blockers per candidate, a few M checks once at load; spatial grid if it streams
  const free = (x: number, z: number, pr: number) => Math.hypot(x, z) > 6 + pr && trail(x, z) < 0.3
    && !blockers.some((c) => Math.hypot(c.x - x, c.z - z) < c.r + pr + 0.5);
  /** random free spot of footprint radius `pr`, accepted with probability want(x, z) */
  const spot = (pr: number, want: (x: number, z: number) => number): [number, number] | null => {
    for (let i = 0; i < 400; i++) {
      const x = (r() * 2 - 1) * inner, z = (r() * 2 - 1) * inner;
      if (r() < want(x, z) && free(x, z, pr)) return [x, z];
    }
    return null;
  };
  const forest = (lo: number) => (x: number, z: number) => smooth01((field.forestAt(x, z) - lo) / 0.4);
  const solid = (c: Collider) => { colliders.push(c); blockers.push(c); };

  const q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), sc = new THREE.Vector3();
  const put = (v: Variant, tint: THREE.Color) => { v.m.push(new THREE.Matrix4().compose(p, q, sc)); v.c.push(tint); };
  const grey = () => new THREE.Color().setScalar(0.85 + 0.25 * r());

  // ~80 mossy rocks: mostly small, every 10th a 1.5-3 m boulder (those collide)
  for (let i = 0; i < 80; i++) {
    const v = rocks[Math.floor(r() * rocks.length)];
    const d = i % 10 === 0 ? 1.5 + 1.5 * r() : 0.25 + 0.9 * r() ** 2; // footprint diameter (m)
    const at = spot(d / 2, () => 1);
    if (!at) continue;
    const s = d / Math.max(v.size.x, v.size.z);
    p.set(at[0], lowest(at[0], at[1], d / 2) - 0.04 * d, at[1]);
    q.setFromEuler(e.set(0, r() * Math.PI * 2, 0));
    sc.set(s, s * (0.8 + 0.4 * r()), s);
    put(v, grey());
    if (d > 1.2) solid({ x: at[0], z: at[1], r: d / 2 * 0.75, h: 0.6 + v.size.y * sc.y }); // h: + the 0.6 m main.ts buries
  }

  // ~14 stumps where the forest is
  for (let i = 0; i < 14; i++) {
    const s = 0.8 + 0.5 * r(), pr = 0.75 * s;
    const at = spot(pr, forest(0.4));
    if (!at) continue;
    p.set(at[0], lowest(at[0], at[1], pr) - 0.03, at[1]);
    q.setFromEuler(e.set(0, r() * Math.PI * 2, 0));
    sc.setScalar(s);
    put(stumps[0], grey());
    solid({ x: at[0], z: at[1], r: 0.6 * s, h: 0.6 + stumps[0].size.y * s });
  }

  // ~10 fallen logs (~3 m along local x): random yaw, pitched to the ground between their ends
  for (let i = 0; i < 10; i++) {
    const s = 0.8 + 0.5 * r(), half = 1.5 * s, yaw = r() * Math.PI * 2;
    const at = spot(half, forest(0.3));
    if (!at) continue;
    const [x, z] = at, ux = Math.cos(yaw), uz = -Math.sin(yaw); // local +x after the yaw
    const y0 = ground(x - ux * half, z - uz * half), y1 = ground(x + ux * half, z + uz * half);
    p.set(x, Math.min((y0 + y1) / 2, ground(x, z)) - 0.06 * s, z);
    q.setFromEuler(e.set(0, yaw, Math.atan2(y1 - y0, 2 * half), 'YZX'));
    sc.setScalar(s);
    put(logs[0], grey());
    for (const k of [-1, 0, 1]) solid({ x: x + ux * k * s, z: z + uz * k * s, r: 0.25 * s, h: 0.6 + logs[0].size.y * s });
  }

  // ~2500 ferns: 40% hug tree bases, the rest favour the forest floor
  const trunks = avoid.filter((c) => Math.abs(c.x) < inner && Math.abs(c.z) < inner);
  const floor = forest(0.3);
  for (let i = 0; i < 2500; i++) {
    let at: [number, number] | null = null;
    if (i % 5 < 2) {
      for (let k = 0; k < 20 && !at && trunks.length; k++) {
        const t = trunks[Math.floor(r() * trunks.length)], a = r() * Math.PI * 2, d = t.r + 0.6 + 2.5 * r() ** 2;
        const x = t.x + d * Math.cos(a), z = t.z + d * Math.sin(a);
        if (Math.abs(x) < inner && Math.abs(z) < inner && free(x, z, 0)) at = [x, z];
      }
    } else at = spot(0, (x, z) => 0.15 + 0.85 * floor(x, z));
    if (!at) continue;
    const s = 0.7 + 0.7 * r();
    p.set(at[0], ground(at[0], at[1]) - 0.03 * s, at[1]);
    q.setFromEuler(e.set((r() - 0.5) * 0.2, r() * Math.PI * 2, (r() - 0.5) * 0.2));
    sc.setScalar(s);
    const v = 0.8 + 0.3 * r(), w = r();
    put(ferns[Math.floor(r() * ferns.length)], new THREE.Color(v * (0.92 + 0.14 * w), v, v * (0.95 - 0.1 * w)));
  }

  // [variants, LOD0 distance, cull distance]; LOD1 never casts shadows
  const lods: InstancedLOD[] = [];
  for (const [set, near, cull] of [[rocks, 20, 120], [stumps, 20, 100], [logs, 25, 100], [ferns, 14, 50]] as const) {
    set.forEach((v, i) => {
      if (v.m.length === 0) return;
      const lod = new InstancedLOD(`${v.material.name}.${i}`, [
        { parts: [{ geometry: v.lod0, material: v.material }], maxDist: near },
        { parts: [{ geometry: v.lod1, material: v.material }], maxDist: Infinity, castShadow: false },
      ], v.m, v.c, cull);
      scene.add(lod.group);
      lods.push(lod);
    });
  }

  return {
    colliders,
    update(_t, _dt, camera) {
      for (const l of lods) l.update(camera);
    },
  };
}
