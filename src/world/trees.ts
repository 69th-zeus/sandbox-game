import * as THREE from 'three/webgpu';
import { positionLocal, positionGeometry, vec3 } from 'three/tsl';
import { windSway } from './wind';
import { InstancedLOD, type LodLevel, type LodPart } from './lod';
import { loadGLTF } from '../assets';
import { painterlyFromLoaded } from '../painterly/material';
import type { Collider } from '../game/controller';
import type { N } from '../painterly/types';

export const BIG = 6; // fir.glb trees 1-6 are full trees, 7-9 saplings (scatter.ts places them)
// raw model metres (before instance scale): the big firs are 8-9.3 m, so their tips get the full weight
const SWAY_REF = 9;
const SWAY_AMP = 0.5; // m per unit of windSway at SWAY_REF
/** the pack's textures are a blue Christmas spruce: pull toward the reel's fresh green (linear multiplier) */
const FOLIAGE_TINT = new THREE.Color().setRGB(0.78, 1, 0.6);
const FOLIAGE_GLOW = 0.45;

/**
 * Wind bend for instanced vegetation, weight = (raw height / ref)^2: trunks and stems barely move, tips most.
 * positionLocal is already instance-transformed here (InstanceNode runs before positionNode), i.e. world
 * space because the meshes sit at the origin; positionGeometry is the raw (baked, recentred) vertex.
 */
export function swayPosition(ref: number, amp: number): N {
  const h = positionGeometry.y.div(ref).clamp(0, 1.5);
  const s = windSway(positionLocal.xz).mul(h.mul(h).mul(amp));
  return positionLocal.add(vec3(s.x, 0, s.y));
}

/** One fir: parts per LOD (bark first), horizontal crown reach and trunk base radius, in model metres. */
export interface Fir { lods: LodPart[][]; reach: number; trunk: number; height: number }

/** A standing big fir the knight can chop down. */
export interface TreeRef {
  /** variant (index into firs) and instance slot in that variant's InstancedLOD (-1: not instanced) */
  vi: number; i: number;
  /** session-stable id (scatter cell) for the felled-trees memory, and the chunk's physics group */
  id: number; group: string;
  x: number; z: number; y: number;
  /** world trunk radius at the base and total height (m) */
  r: number; height: number;
  m: THREE.Matrix4;
  collider: Collider;
  hp: number;
  alive: boolean;
}

/**
 * fir.glb holds 9 trees side by side along x with LOD k shifted to z = -10k. Bake every node transform
 * into a geometry copy (the cached gltf stays untouched) and move each tree's LODs onto the origin,
 * centred on its LOD0 bark bbox, base at y = 0.
 */
export async function loadFirs(): Promise<Fir[]> {
  const gltf = await loadGLTF('fir.glb');
  gltf.scene.updateMatrixWorld(true);
  const firs: Fir[] = Array.from({ length: 9 }, () => ({ lods: [[], [], [], []], reach: 0, trunk: 0, height: 0 }));
  const mats = new Map<string, THREE.Material>();
  let found = 0;
  gltf.scene.traverse((o) => {
    // sanitized names: Christmas_tree[_n]_LOD{k}_{Bark|Brunches}_Mat_0 / ..._LOD3_Christmas_tree_n_Billboard_Mat_0
    const m = /^Christmas_tree(?:_(\d))?_LOD(\d)_(Bark)?/.exec(o.name);
    const mesh = o as THREE.Mesh;
    if (!m || !mesh.isMesh) return;
    const tree = Number(m[1] ?? 1) - 1, sapling = tree >= BIG;
    const lod = Number(m[2]);
    const src = mesh.material as THREE.Material, key = `${src.uuid}${sapling}${lod > 0}`;
    let material = mats.get(key);
    if (!material) {
      // saplings share Bark/Brunches with the big firs but are ~1.5 m raw: own copy so their tips move too
      const foliage = (src as THREE.MeshStandardMaterial).alphaTest > 0; // branch + billboard cards
      const pm = painterlyFromLoaded(src, { rim: foliage ? 0 : 0.15 }); // rim on needle cards reads as frost
      if (foliage) {
        pm.color.multiply(FOLIAGE_TINT);
        // fake translucency/sky bounce: needle cards facing away from the light would otherwise go black
        pm.emissiveNode = (pm.colorNode as N).rgb.mul(FOLIAGE_GLOW);
      }
      pm.positionNode = sapling ? swayPosition(1.5, 0.1) : swayPosition(SWAY_REF, SWAY_AMP);
      // alpha-tested foliage is the frame's biggest cost: metalness is 0 anyway, roughness a constant (overcast)
      pm.metalnessMap = pm.roughnessMap = null;
      pm.metalness = 0;
      pm.roughness = 0.85;
      if (lod > 0) pm.normalMap = null; // ponytail: needle normal detail is gone under Kuwahara past LOD0 (14 m)
      mats.set(key, (material = pm));
    }
    const part = { geometry: mesh.geometry.clone().applyMatrix4(mesh.matrixWorld), material };
    const parts = firs[tree].lods[lod];
    if (m[3]) parts.unshift(part); else parts.push(part);
    found++;
  });
  console.assert(found === 63, `fir.glb: expected 63 meshes, got ${found}`);

  const c = new THREE.Vector3(), box = new THREE.Box3();
  firs.forEach((f, t) => {
    const bark0 = f.lods[0][0].geometry;
    bark0.computeBoundingBox();
    bark0.boundingBox!.getCenter(c);
    const cx = c.x, cz = c.z;
    f.lods.forEach((parts, k) => {
      box.makeEmpty();
      for (const { geometry: g } of parts) {
        g.translate(-cx, 0, -cz + 10 * k);
        g.computeBoundingBox(); // translate only refreshes an existing box
        box.union(g.boundingBox!);
      }
      box.getCenter(c);
      console.assert(Math.hypot(c.x, c.z) < 0.5 && Math.abs(box.min.y) < 0.1, `fir ${t + 1} LOD${k} not on the origin`, box);
    });
    // the bark mesh carries the branch wood too, and branches start ~0.4 m up: trunk radius from below that
    for (const { geometry } of f.lods[0]) {
      const p = geometry.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const r = Math.hypot(p.getX(i), p.getZ(i));
        f.reach = Math.max(f.reach, r);
        f.height = Math.max(f.height, p.getY(i));
        if (geometry === bark0 && p.getY(i) < 0.35) f.trunk = Math.max(f.trunk, r);
      }
    }
  });
  return firs;
}

/** one InstancedLOD per fir variant, shared by every chunk */
export function treeLods(firs: Fir[]) {
  return firs.map((f, i) => {
    const levels: LodLevel[] = i < BIG
      ? [
          { parts: f.lods[0], maxDist: 14, castShadow: true },
          { parts: f.lods[1], maxDist: 32, castShadow: true }, // LOD0+LOD1 cover the ±32 m shadow box (main.ts SHADOW_HALF)
          { parts: f.lods[2], maxDist: 60, castShadow: false },
          { parts: f.lods[3], maxDist: Infinity, castShadow: false },
        ]
      : [
          { parts: f.lods[0], maxDist: 20, castShadow: true },
          { parts: f.lods[3], maxDist: Infinity, castShadow: false },
        ];
    return new InstancedLOD(`fir${i + 1}`, levels, true, i < BIG ? 110 : 90, 256);
  });
}
