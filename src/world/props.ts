import * as THREE from 'three/webgpu';
import { InstancedLOD } from './lod';
import { swayPosition } from './trees';
import { PROP, PROP_LOG, PROP_ROCK, PROP_STUMP } from './scatter';
import { loadGLTF } from '../assets';
import { painterlyFromLoaded } from '../painterly/material';
import type { Collider } from '../game/controller';

/** One prop variant (LOD0 + LOD1 sharing a material) and its shared InstancedLOD. */
interface Variant {
  lod0: THREE.BufferGeometry;
  lod1: THREE.BufferGeometry;
  material: THREE.MeshStandardNodeMaterial;
  /** LOD0 bbox size, model metres */
  size: THREE.Vector3;
  lod?: InstancedLOD;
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
    out.push({ lod0, lod1, material, size: lod0.boundingBox!.getSize(new THREE.Vector3()) });
  }
  return out;
}

/** Poly Haven rocks, stumps, logs and ferns: one InstancedLOD per variant across all chunks (set order = PROP_* ids). */
export async function loadProps(root: THREE.Object3D) {
  const [rocks1, rocks2, stumps, logs, ferns] = await Promise.all([
    loadSet('rock_moss_set_01', 0.15), loadSet('rock_moss_set_02', 0.15),
    loadSet('tree_stump_01', 0.15), loadSet('dead_tree_trunk', 0.15), loadSet('fern_02', 0.1),
  ]);
  ferns[0].material.positionNode = swayPosition(0.4, 0.08); // one material for all ferns; raw fern height ~0.2-0.4 m
  const sets = [[...rocks1, ...rocks2], stumps, logs, ferns];
  // [LOD0 distance, cull distance]; LOD1 never casts shadows
  const dist = [[20, 110], [20, 100], [25, 100], [14, 50]];
  const lods: InstancedLOD[] = [];
  sets.forEach((set, si) => set.forEach((v, i) => {
    v.lod = new InstancedLOD(`${v.material.name}.${i}`, [
      { parts: [{ geometry: v.lod0, material: v.material }], maxDist: dist[si][0] },
      { parts: [{ geometry: v.lod1, material: v.material }], maxDist: Infinity, castShadow: false },
    ], true, dist[si][1], si === 3 ? 512 : 64);
    root.add(v.lod.group);
    lods.push(v.lod);
  }));

  const q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), sc = new THREE.Vector3();
  return {
    lods,
    /**
     * instance prop record k of a chunk (scatter.ts PROP layout): slots go to `slots` (for unloading), solid footprints
     * to `colliders` (h includes the 0.6 m the world buries every collider by)
     */
    add(rec: Float64Array, k: number, slots: [InstancedLOD, number][], colliders: Collider[]) {
      const o = k * PROP, set = rec[o], vs = sets[set], v = vs[Math.min(vs.length - 1, Math.floor(rec[o + 1] * vs.length))];
      const x = rec[o + 2], z = rec[o + 4], size = rec[o + 8], syf = rec[o + 9];
      const s = set === PROP_ROCK ? size / Math.max(v.size.x, v.size.z) : size;
      p.set(x, rec[o + 3], z);
      q.setFromEuler(e.set(rec[o + 5], rec[o + 6], rec[o + 7], set === PROP_LOG ? 'YZX' : 'XYZ'));
      sc.set(s, s * syf, s);
      slots.push([v.lod!, v.lod!.add(new THREE.Matrix4().compose(p, q, sc), new THREE.Color(rec[o + 10], rec[o + 11], rec[o + 12]))]);
      const h = 0.6 + v.size.y * s * syf;
      if (set === PROP_ROCK && size > 1.2) colliders.push({ x, z, r: size / 2 * 0.75, h }); // boulders only
      else if (set === PROP_STUMP) colliders.push({ x, z, r: 0.6 * s, h });
      else if (set === PROP_LOG) {
        const ux = Math.cos(rec[o + 6]), uz = -Math.sin(rec[o + 6]); // local +x after the yaw
        for (const kk of [-1, 0, 1]) colliders.push({ x: x + ux * kk * s, z: z + uz * kk * s, r: 0.25 * s, h });
      }
    },
  };
}

export type Props = Awaited<ReturnType<typeof loadProps>>;
