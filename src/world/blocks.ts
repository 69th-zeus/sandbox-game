import * as THREE from 'three/webgpu';
import { rng, type Field } from './height';
import { groundAt, trails, smooth01 } from './terrain';
import { InstancedLOD, type LodPart, type LodLevel } from './lod';
import { swayPosition } from './trees';
import { loadGLTF } from '../assets';
import { painterlyFromLoaded } from '../painterly/material';
import type { Collider } from '../game/controller';
import type { Target, Hit } from '../game/combat';
import type { Physics, Dyn } from '../physics/physics';

/**
 * Seeded world blocks: each seed picks a landmark, maybe a woodcutter's camp, a few flora kits and a few variants of
 * each, so new seeds give different places, not just different noise. Everything comes from the contract GLBs that
 * scripts/build-assets.mjs writes (root children "<part>", "<part>_LOD1", "<part>_LOD2"; base at y = 0, centred).
 * A kit whose file is missing is skipped.
 */

type Landmark = 'chapel' | 'law_ruin' | 'graveyard';
const LANDMARK_R: Record<Landmark, number> = { chapel: 15, law_ruin: 10, graveyard: 7 }; // chapel 26 x 18 m, law ruin 13.5 m square

type Where = 'clearing' | 'edge' | 'forest' | 'trunks';
interface Flora {
  file: string; chance: number; count: number; variants: number;
  /** instances per patch (clumps) */
  patch: number; scale: [number, number];
  /** LOD0 distance and cull distance (m) */
  near: number; cull: number;
  shadow: boolean; sway: number; where: Where;
  /** trunk collider radius per metre of part width (dead firs, logs) */
  solid?: number;
}
const FLORA: Flora[] = [
  { file: 'flora/bushes.glb', chance: 1, count: 130, variants: 3, patch: 1, scale: [0.8, 1.3], near: 14, cull: 80, shadow: true, sway: 0.05, where: 'edge' },
  { file: 'flora/grass_tufts.glb', chance: 0.4, count: 360, variants: 3, patch: 5, scale: [0.8, 1.4], near: 10, cull: 45, shadow: false, sway: 0.1, where: 'clearing' },
  { file: 'flora/male_fern.glb', chance: 0.6, count: 220, variants: 2, patch: 3, scale: [0.8, 1.3], near: 10, cull: 55, shadow: true, sway: 0.08, where: 'forest' },
  { file: 'flora/gentian.glb', chance: 0.5, count: 200, variants: 2, patch: 6, scale: [0.8, 1.2], near: 8, cull: 40, shadow: false, sway: 0.06, where: 'clearing' },
  { file: 'flora/lungwort.glb', chance: 0.5, count: 160, variants: 2, patch: 5, scale: [0.8, 1.2], near: 8, cull: 40, shadow: false, sway: 0.06, where: 'edge' },
  { file: 'flora/fly_agaric.glb', chance: 0.7, count: 80, variants: 2, patch: 3, scale: [0.8, 1.3], near: 6, cull: 30, shadow: false, sway: 0, where: 'trunks' },
  { file: 'trees/dead_firs.glb', chance: 0.5, count: 22, variants: 3, patch: 1, scale: [0.9, 1.15], near: 20, cull: 140, shadow: true, sway: 0, where: 'edge', solid: 0.08 },
  { file: 'props/mossy_log.glb', chance: 0.6, count: 8, variants: 1, patch: 1, scale: [0.9, 1.2], near: 18, cull: 90, shadow: true, sway: 0, where: 'forest' },
];

export interface BlockPlan {
  landmark: Landmark | null;
  landmarkAt: [number, number];
  camp: [number, number] | null;
  dummy: [number, number];
  /** clearing centres for deer herds */
  herds: THREE.Vector2[];
  flora: Flora[];
  /** footprints kept free of trees and props */
  reserved: Collider[];
}

/** where things go, decided from the field alone, before trees are planted (they keep off `reserved`) */
export function planBlocks(field: Field, size: number): BlockPlan {
  const r = rng(field.seed + 101);
  const trail = trails(field.seed);
  const inner = size / 2 - 26;
  const slope = (x: number, z: number) => Math.hypot(field.heightAt(x + 1, z) - field.heightAt(x - 1, z), field.heightAt(x, z + 1) - field.heightAt(x, z - 1)) / 2;
  /** flat, open, off the trails: lower is better, sampled over the footprint */
  const open = (x: number, z: number, rad: number, forestW = 1) => {
    let s = 0;
    for (let k = 0; k < 8; k++) {
      const px = x + rad * 0.7 * Math.cos(k * Math.PI / 4), pz = z + rad * 0.7 * Math.sin(k * Math.PI / 4);
      s += 3 * slope(px, pz) + forestW * field.forestAt(px, pz) + trail(px, pz);
    }
    return s;
  };
  const best = (dMin: number, dMax: number, score: (x: number, z: number) => number): [number, number] => {
    let out: [number, number] = [dMin, 0], bs = Infinity;
    for (let i = 0; i < 80; i++) {
      const a = r() * Math.PI * 2, d = dMin + (dMax - dMin) * r();
      const x = Math.sin(a) * d, z = Math.cos(a) * d;
      if (Math.abs(x) > inner || Math.abs(z) > inner) continue;
      const s = score(x, z);
      if (s < bs) { bs = s; out = [x, z]; }
    }
    return out;
  };

  const kinds: Landmark[] = ['chapel', 'law_ruin', 'graveyard'];
  const landmark = r() < 0.9 ? kinds[Math.floor(r() * kinds.length)] : null;
  const LR = landmark ? LANDMARK_R[landmark] : 0;
  const landmarkAt = best(26, 52, (x, z) => open(x, z, LR));
  const away = (x: number, z: number, d: number) => (landmark && Math.hypot(x - landmarkAt[0], z - landmarkAt[1]) < LR + d ? 99 : 0);
  // the camp sits at a forest edge, near enough to find from spawn
  const camp = r() < 0.75 ? best(15, 34, (x, z) => open(x, z, 6, 0) + 8 * Math.abs(field.forestAt(x, z) - 0.4) + away(x, z, 10)) : null;
  // dummy in front of the spawn camera (CameraRig yaw pi/4 in main.ts)
  const dummy: [number, number] = [Math.sin(Math.PI / 4 + 0.25) * 6, Math.cos(Math.PI / 4 + 0.25) * 6];
  const herds: THREE.Vector2[] = [];
  for (let k = 0; k < 2; k++) { // off the camp (r 6.5 + spawn spread + wander) and the other herd
    const [x, z] = best(30, 62, (x, z) => open(x, z, 8) + away(x, z, 12)
      + (camp && Math.hypot(x - camp[0], z - camp[1]) < 20 ? 99 : 0)
      + (herds.some((h) => Math.hypot(x - h.x, z - h.y) < 25) ? 99 : 0));
    herds.push(new THREE.Vector2(x, z));
  }

  const reserved: Collider[] = [{ x: dummy[0], z: dummy[1], r: 1.2 }];
  if (landmark) reserved.push({ x: landmarkAt[0], z: landmarkAt[1], r: LR });
  if (camp) reserved.push({ x: camp[0], z: camp[1], r: 6.5 });
  return { landmark, landmarkAt, camp, dummy, herds, flora: FLORA.filter((f) => r() < f.chance), reserved };
}

/** start the downloads early: loadGLTF caches the promises, buildBlocks awaits the same ones */
export function prefetchBlocks(plan: BlockPlan) {
  for (const f of filesOf(plan)) loadGLTF(f).catch(() => {});
}

function filesOf(plan: BlockPlan) {
  const files = ['props/combat_dummy.glb', ...plan.flora.map((f) => f.file)];
  if (plan.landmark === 'chapel') files.push('landmarks/chapel.glb');
  if (plan.landmark === 'law_ruin') files.push('landmarks/law_ruin.glb');
  if (plan.landmark === 'graveyard') files.push('landmarks/tomb.glb', 'landmarks/transi.glb', 'landmarks/cross.glb');
  if (plan.camp) files.push('props/campfire.glb', 'props/log_pile.glb', 'props/cart.glb', 'props/chopping_block.glb', 'props/firewood.glb', 'props/barrel_crate.glb', 'props/old_barrel.glb', 'weapons/axe.glb');
  return files;
}

/** a contract part: LOD nodes of the cached glTF, baked into geometry copies on first use (unused variants cost nothing) */
interface Part { nodes: THREE.Object3D[]; size: THREE.Vector3; baked?: LodPart[][] }
type Kit = Map<string, Part>;

interface Breakable { obj: 'barrel' | 'crate'; lod: () => InstancedLOD; i: number; m: THREE.Matrix4; c: Collider; alive: boolean; target: Target }

export async function buildBlocks(root: THREE.Object3D, field: Field, size: number, plan: BlockPlan, avoid: Collider[]) {
  const r = rng(field.seed + 202);
  const trail = trails(field.seed);
  const ground = (x: number, z: number) => groundAt(field, size, x, z);
  const lowest = (x: number, z: number, rad: number) => {
    let y = ground(x, z);
    for (let a = 0; a < 8; a++) y = Math.min(y, ground(x + rad * Math.cos(a * Math.PI / 4), z + rad * Math.sin(a * Math.PI / 4)));
    return y;
  };

  // --- kits: painterly materials per source material, per build (world.dispose frees them)
  const mats = new Map<THREE.Material, THREE.MeshStandardNodeMaterial>();
  const material = (src: THREE.Material, sway?: [number, number]) => {
    let m = mats.get(src);
    if (!m) {
      m = painterlyFromLoaded(src, { rim: 0.15 });
      if (!m.alphaTest) m.side = THREE.FrontSide; // closed scans: half the raster, no double-sided shadow acne
      // no environment map in the world (main.ts puts the HDRI on the knight only): metallic texels would render black
      m.metalness = 0; m.metalnessMap = null;
      if (sway && sway[1] > 0) m.positionNode = swayPosition(sway[0], sway[1]);
      mats.set(src, m);
    }
    return m;
  };
  const kits = new Map<string, Kit | null>();
  await Promise.all(filesOf(plan).map(async (f) => {
    try {
      const gltf = await loadGLTF(f);
      gltf.scene.updateMatrixWorld(true);
      const kit: Kit = new Map();
      for (const node of gltf.scene.children) {
        const [, name, lod] = /^(.*?)(?:_LOD(\d))?$/.exec(node.name)!;
        const part = kit.get(name) ?? kit.set(name, { nodes: [], size: new THREE.Vector3() }).get(name)!;
        part.nodes[Number(lod ?? 0)] = node;
        if (!lod) new THREE.Box3().setFromObject(node).getSize(part.size);
      }
      kits.set(f, kit);
    } catch (e) {
      console.warn(`blocks: ${f} not built yet, skipped`, e);
      kits.set(f, null);
    }
  }));
  const levelsOf = (part: Part, sway?: [number, number]) => part.baked ??= part.nodes.filter(Boolean).map((n) => {
    const out: LodPart[] = [];
    n.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) out.push({ geometry: mesh.geometry.clone().applyMatrix4(mesh.matrixWorld), material: material(mesh.material as THREE.Material, sway) });
    });
    return out;
  });

  // --- instance registry: one InstancedLOD per used part
  interface Slot { part: Part; m: THREE.Matrix4[]; c: THREE.Color[]; near: number; cull: number; shadow: boolean; sway?: [number, number]; lod?: InstancedLOD }
  const slots = new Map<Part, Slot>();
  const _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _e = new THREE.Euler();
  const place = (part: Part, x: number, y: number, z: number, yaw: number, s: number, o: { near: number; cull: number; shadow: boolean; sway?: [number, number]; tilt?: [number, number] }) => {
    const slot = slots.get(part) ?? slots.set(part, { part, m: [], c: [], ...o }).get(part)!;
    const m = new THREE.Matrix4().compose(_p.set(x, y, z), _q.setFromEuler(_e.set(o.tilt?.[0] ?? 0, yaw, o.tilt?.[1] ?? 0, 'YXZ')), _s.setScalar(s));
    slot.m.push(m);
    const v = 0.88 + 0.2 * r();
    slot.c.push(new THREE.Color(v, v, v));
    return { slot, i: slot.m.length - 1, m };
  };
  const get = (file: string, name: string) => kits.get(file)?.get(name);
  const names = (file: string, re: RegExp) => [...(kits.get(file)?.keys() ?? [])].filter((n) => re.test(n));

  const colliders: Collider[] = [];
  const statics: THREE.BufferGeometry[] = []; // world-space triangles (walk-in ruins, cart, log pile)
  const perches: THREE.Vector3[] = [];
  const _ray = new THREE.Raycaster(), _down = new THREE.Vector3(0, -1, 0), _probe = new THREE.Mesh(undefined, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  /** crow perch on the placed part's top surface above (x, z); no hit = no perch (wildlife tops up with ground spots) */
  const perchOn = (part: Part, m: THREE.Matrix4, x: number, z: number) => {
    _ray.set(new THREE.Vector3(x, 1e3, z), _down);
    let y = -Infinity;
    for (const lp of levelsOf(part)[0]) {
      _probe.geometry = lp.geometry; _probe.matrixWorld.copy(m);
      y = Math.max(y, _ray.intersectObject(_probe, false)[0]?.point.y ?? -Infinity);
    }
    if (y > -Infinity) perches.push(new THREE.Vector3(x, y, z));
  };
  const blockers = [...avoid, ...plan.reserved]; // flora keeps off the camp / landmark / dummy footprints too
  const solid = (c: Collider) => { colliders.push(c); blockers.push(c); };
  /** world-space copy of a part's lowest LOD for a static triangle collider */
  const staticMesh = (part: Part, m: THREE.Matrix4) => {
    const lv = levelsOf(part);
    for (const lp of lv[lv.length - 1]) statics.push(lp.geometry.clone().applyMatrix4(m));
  };
  const PROP = { near: 16, cull: 90, shadow: true };
  const BIG = { near: 30, cull: 160, shadow: true };

  // --- landmark
  if (plan.landmark) {
    const [x, z] = plan.landmarkAt;
    const yaw = Math.atan2(-x, -z) + (r() - 0.5) * 0.8; // roughly facing spawn
    const R = LANDMARK_R[plan.landmark];
    if (plan.landmark === 'graveyard') {
      const fwd = (lx: number, lz: number): [number, number] => [x + lx * Math.cos(yaw) + lz * Math.sin(yaw), z - lx * Math.sin(yaw) + lz * Math.cos(yaw)];
      const cross = get('landmarks/cross.glb', 'cross'), tomb = get('landmarks/tomb.glb', 'tomb'), transi = get('landmarks/transi.glb', 'transi');
      if (cross) { const [cx, cz] = fwd(0, -2.2); const { m } = place(cross, cx, lowest(cx, cz, 0.5) - 0.1, cz, yaw, 1, BIG); solid({ x: cx, z: cz, r: 0.4, h: 3 }); perchOn(cross, m, cx, cz); }
      if (tomb) {
        const [tx, tz] = fwd(0, 0.6);
        const { m } = place(tomb, tx, lowest(tx, tz, 1) - 0.05, tz, yaw + Math.PI / 2, 1, BIG);
        for (const k of [-0.6, 0, 0.6]) { const [cx, cz] = fwd(0, 0.6 + k); solid({ x: cx, z: cz, r: 0.35, h: 1.6 }); } // yaw + 90: its long model X runs along local z
        perchOn(tomb, m, tx, tz);
      }
      if (transi) { const [sx, sz] = fwd(2.8, -0.6); place(transi, sx, lowest(sx, sz, 0.6) - 0.05, sz, yaw - 0.3, 1, BIG); solid({ x: sx, z: sz, r: 0.55, h: 3 }); }
    } else {
      const part = get(`landmarks/${plan.landmark}.glb`, plan.landmark) ?? [...(kits.get(`landmarks/${plan.landmark}.glb`)?.values() ?? [])][0];
      if (part) {
        const y = lowest(x, z, R * 0.6) - 0.25;
        const { m } = place(part, x, y, z, yaw, 1, { near: 35, cull: 200, shadow: true });
        staticMesh(part, m);
        blockers.push({ x, z, r: R });
        perchOn(part, m, x, z);
      }
    }
  }

  // --- woodcutter's camp: fire, log pile, cart, chopping block with an axe in it, firewood, breakable barrels/crates
  const breakables: Breakable[] = [];
  if (plan.camp) {
    const [x, z] = plan.camp;
    const yaw = r() * Math.PI * 2;
    const at = (lx: number, lz: number): [number, number] => [x + lx * Math.cos(yaw) + lz * Math.sin(yaw), z - lx * Math.sin(yaw) + lz * Math.cos(yaw)];
    const put = (file: string, name: string, lx: number, lz: number, dyaw: number, o = PROP, sink = 0.03) => {
      const part = get(file, name);
      if (!part) return null;
      const [px, pz] = at(lx, lz);
      const rad = Math.max(part.size.x, part.size.z) / 2;
      return { part, ...place(part, px, lowest(px, pz, rad) - sink, pz, yaw + dyaw, 1, o), px, pz, rad };
    };
    // ponytail: stone_campfire.glb still carries a 6 m baked ground patch; use it once that is trimmed
    const fire = put('props/campfire.glb', 'campfire', 0, 0, 0);
    if (fire) solid({ x: fire.px, z: fire.pz, r: fire.rad * 0.7, h: 1 });
    const pile = put('props/log_pile.glb', 'log_pile', 3.4, -1.6, Math.PI / 2 + (r() - 0.5) * 0.3);
    if (pile) { staticMesh(pile.part, pile.m); blockers.push({ x: pile.px, z: pile.pz, r: pile.rad }); perchOn(pile.part, pile.m, pile.px, pile.pz); }
    const cart = put('props/cart.glb', 'cart', -3.6, -1.2, 0.35);
    if (cart) { staticMesh(cart.part, cart.m); blockers.push({ x: cart.px, z: cart.pz, r: cart.rad }); }
    const block = put('props/chopping_block.glb', 'chopping_block', 2.0, 2.0, r() * 6);
    if (block) {
      solid({ x: block.px, z: block.pz, r: block.rad * 0.8, h: 1.4 });
      perchOn(block.part, block.m, block.px, block.pz);
      const axe = get('weapons/axe.glb', 'axe');
      // bit buried in the top, haft rising ~35 deg: tilt X by 90+35 deg turns the bit (+Z) down and the head (+Y) low,
      // so the grip origin sits up and back from the block centre by the head distance
      if (axe) {
        const ay = yaw + 1.2, T = Math.PI / 2 + 0.6, L = axe.size.y * 0.8;
        place(axe, block.px - L * Math.sin(T) * Math.sin(ay), block.m.elements[13] + block.part.size.y - L * Math.cos(T) - 0.05, block.pz - L * Math.sin(T) * Math.cos(ay), ay, 1, { ...PROP, tilt: [T, 0] });
      }
    }
    const wood = names('props/firewood.glb', /^firewood_\d+$/);
    for (let k = 0; k < Math.min(5, wood.length); k++) {
      const a = r() * Math.PI * 2, d = 0.6 + 0.8 * r();
      const [px, pz] = at(2.0 + Math.cos(a) * d, 2.0 + Math.sin(a) * d);
      place(get('props/firewood.glb', wood[k])!, px, ground(px, pz) - 0.02, pz, r() * 6, 1, PROP);
    }
    const old = put('props/old_barrel.glb', 'old_barrel', -2.2, -2.6, r() * 6);
    if (old) solid({ x: old.px, z: old.pz, r: old.rad * 0.85, h: 1.6 });
    // breakables near the cart and pile
    const spots: [number, number, 'barrel' | 'crate'][] = [[-2.0, 0.4, 'barrel'], [-1.4, 1.2, 'crate'], [3.2, 0.4, 'crate'], [4.2, 0.9, 'barrel'], [-4.6, 1.1, 'crate']];
    for (const [lx, lz, obj] of spots) {
      if (r() < 0.25) continue;
      const p = put('props/barrel_crate.glb', obj, lx, lz, r() * 6, PROP, 0.01);
      if (!p) continue;
      const c: Collider = { x: p.px, z: p.pz, r: p.rad * 0.85, h: p.part.size.y + 0.6 };
      solid(c);
      const b: Breakable = {
        obj, lod: () => p.slot.lod!, i: p.i, m: p.m, c, alive: true,
        target: { kind: 'prop', x: p.px, z: p.pz, y0: p.m.elements[13], y1: p.m.elements[13] + Math.max(1.2, p.part.size.y), r: p.rad, fx: 'chips', alive: () => b.alive, hit: (h) => smash(b, h) },
      };
      breakables.push(b);
    }
  }

  // --- training dummy (M3): wobbles on a spring and flashes when hit
  let dummy: { group: THREE.Group; tilt: THREE.Vector2; vel: THREE.Vector2; flash: number; mats: THREE.MeshStandardNodeMaterial[]; target: Target } | null = null;
  const dpart = get('props/combat_dummy.glb', 'dummy');
  if (dpart) {
    const [x, z] = plan.dummy;
    const y = lowest(x, z, 0.4) - 0.04;
    const pivot = new THREE.Group();
    pivot.position.set(x, y, z);
    const body = new THREE.Group();
    body.rotation.y = Math.atan2(-x, -z); // faces spawn
    const dm: THREE.MeshStandardNodeMaterial[] = [];
    for (const lp of levelsOf(dpart)[0]) {
      const mesh = new THREE.Mesh(lp.geometry, lp.material);
      mesh.castShadow = mesh.receiveShadow = true;
      body.add(mesh);
      dm.push(lp.material as THREE.MeshStandardNodeMaterial);
    }
    pivot.add(body);
    root.add(pivot);
    solid({ x, z, r: 0.32, h: dpart.size.y + 0.6 });
    perches.push(new THREE.Vector3(x, y + dpart.size.y, z));
    const d = {
      group: pivot, tilt: new THREE.Vector2(), vel: new THREE.Vector2(), flash: 0, mats: dm,
      target: {
        kind: 'dummy', x, z, y0: y, y1: y + dpart.size.y, r: 0.35, fx: 'chips', alive: () => true,
        hit(h: Hit) {
          // spin about the horizontal axis across the blow: tilt vector (x, z) = rotation about world X and Z
          const kick = h.heavy ? 2.8 : 1.5;
          d.vel.x += h.dir.z * kick; d.vel.y -= h.dir.x * kick;
          d.flash = 1;
        },
      } as Target,
    };
    dummy = d;
  }

  // --- flora: a few variants of each picked kit, scattered by forest density
  const free = (x: number, z: number, pr: number) => Math.hypot(x, z) > 7 && trail(x, z) < 0.3
    && !blockers.some((c) => Math.hypot(c.x - x, c.z - z) < c.r + pr + 0.3); // ponytail: linear scan like props.ts, once at load
  const inner = size / 2 - 20;
  const want: Record<Where, (x: number, z: number) => number> = {
    clearing: (x, z) => 1 - smooth01((field.forestAt(x, z) - 0.2) / 0.3),
    edge: (x, z) => Math.max(0, 1 - 3 * Math.abs(field.forestAt(x, z) - 0.45)),
    forest: (x, z) => smooth01((field.forestAt(x, z) - 0.35) / 0.4),
    trunks: () => 1,
  };
  const trunks = avoid.filter((c) => Math.abs(c.x) < inner && Math.abs(c.z) < inner && c.r < 1);
  for (const f of plan.flora) {
    const all = [...(kits.get(f.file)?.keys() ?? [])];
    if (!all.length) continue;
    const pick = all.sort(() => r() - 0.5).slice(0, f.variants).map((n) => get(f.file, n)!); // seeded shuffle
    for (let n = 0; n < f.count;) {
      let at: [number, number] | null = null;
      for (let k = 0; k < 30 && !at; k++) {
        let x: number, z: number;
        if (f.where === 'trunks' && trunks.length) {
          const t = trunks[Math.floor(r() * trunks.length)], a = r() * Math.PI * 2, dd = t.r + 0.4 + 1.6 * r();
          x = t.x + Math.cos(a) * dd; z = t.z + Math.sin(a) * dd;
          if (Math.hypot(x, z) < 7 || trail(x, z) > 0.3) continue;
        } else {
          x = (r() * 2 - 1) * inner; z = (r() * 2 - 1) * inner;
          if (r() > want[f.where](x, z) || !free(x, z, f.solid ? 1 : 0.2)) continue;
        }
        at = [x, z];
      }
      if (!at) { n++; continue; }
      for (let k = 0; k < f.patch && n < f.count; k++, n++) {
        const part = pick[Math.floor(r() * pick.length)];
        const a = r() * Math.PI * 2, dd = k ? 0.3 + 1.2 * r() : 0;
        const x = at[0] + Math.cos(a) * dd, z = at[1] + Math.sin(a) * dd;
        const s = f.scale[0] + (f.scale[1] - f.scale[0]) * r();
        const sway: [number, number] | undefined = f.sway ? [part.size.y, f.sway] : undefined;
        const yaw = r() * Math.PI * 2;
        let y = ground(x, z) - 0.03 * s, tilt: [number, number] = [(r() - 0.5) * 0.12, (r() - 0.5) * 0.12];
        if (f.file.includes('mossy_log')) { // ~3 m along model x: pitch it to the ground between its ends, like props.ts logs
          const L = part.size.x * s / 2, ux = Math.cos(yaw), uz = -Math.sin(yaw);
          const y0 = ground(x - ux * L, z - uz * L), y1 = ground(x + ux * L, z + uz * L);
          y = Math.min((y0 + y1) / 2, ground(x, z)) - 0.06 * s;
          tilt = [0, Math.atan2(y1 - y0, 2 * L)];
        }
        const { m } = place(part, x, y, z, yaw, s, { near: f.near, cull: f.cull, shadow: f.shadow, sway, tilt });
        if (f.solid) solid({ x, z, r: Math.max(0.2, f.solid * Math.min(part.size.x, part.size.z) * s) });
        if (f.file.includes('mossy_log')) perchOn(part, m, x, z);
      }
    }
  }

  // --- realise the instance slots
  const lods: InstancedLOD[] = [];
  for (const slot of slots.values()) {
    const lv = levelsOf(slot.part, slot.sway);
    const levels: LodLevel[] = lv.map((parts, k) => ({
      parts,
      maxDist: k === lv.length - 1 ? Infinity : slot.near * (k === 0 ? 1 : 2.5),
      castShadow: slot.shadow && k < (lv.length > 2 ? 2 : 1),
    }));
    slot.lod = new InstancedLOD(`block.${slot.part.nodes[0].name}`, levels, slot.m, slot.c, slot.cull);
    root.add(slot.lod.group);
    lods.push(slot.lod);
  }

  // --- smashing: hide the intact instance, its pre-broken pieces (they reassemble at the same transform) fly off
  let ph: Physics | null = null, drop: ((c: Collider) => void) | null = null;
  const debris: Dyn[] = [];
  const MAX_DEBRIS = 48;
  const _v = new THREE.Vector3(), _w = new THREE.Vector3();
  function smash(b: Breakable, h: Hit) {
    if (!b.alive || !ph) return;
    b.alive = false;
    b.lod().hide(b.i);
    drop?.(b.c);
    h.heavy = true;
    b.m.decompose(_p, _q, _s);
    // props sit at the lowest ground under them: on a slope the uphill pieces would spawn under the heightfield and drop through
    // (the pre-broken pieces lie splayed wider than the intact prop, hence the wider ring)
    let top = ground(_p.x, _p.z);
    for (const rr of [b.c.r, b.c.r + 0.45]) for (let a = 0; a < 8; a++) top = Math.max(top, ground(_p.x + rr * Math.cos(a * Math.PI / 4), _p.z + rr * Math.sin(a * Math.PI / 4)));
    _p.y = Math.max(_p.y, top) + 0.08;
    for (const name of names('props/barrel_crate.glb', new RegExp(`^${b.obj}_broken_\\d+$`))) {
      const part = get('props/barrel_crate.glb', name)!;
      const piece = new THREE.Group();
      piece.position.copy(_p); piece.quaternion.copy(_q); piece.scale.copy(_s);
      const box = new THREE.Box3();
      for (const lp of levelsOf(part)[0]) {
        const mesh = new THREE.Mesh(lp.geometry, lp.material);
        mesh.castShadow = true;
        piece.add(mesh);
        lp.geometry.computeBoundingBox();
        box.union(lp.geometry.boundingBox!);
      }
      root.add(piece);
      // collide as the piece's box, at least 12 cm on every axis: 7 cm planks and lids spinning on the heightfield sink
      // through it even with CCD (it only covers linear motion)
      const c = box.getCenter(new THREE.Vector3()).multiply(_s), e = box.getSize(new THREE.Vector3()).multiply(_s).max(_w.setScalar(0.12)).multiplyScalar(0.5);
      const pts: number[] = [];
      for (let k = 0; k < 8; k++) pts.push(c.x + (k & 1 ? e.x : -e.x), c.y + (k & 2 ? e.y : -e.y), c.z + (k & 4 ? e.z : -e.z));
      const dyn = ph.addDynamic(ph.hull(pts), piece, { mass: 3, friction: 0.8, restitution: 0.1, linearDamping: 0.1, angularDamping: 0.5, ccd: true, debris: true }, 'world');
      _v.copy(h.dir).multiplyScalar(2.5 + 2 * r()).add(_w.set((r() - 0.5) * 2, 1.5 + 2 * r(), (r() - 0.5) * 2));
      ph.velocity(dyn.id, _v, _w.set((r() - 0.5) * 8, (r() - 0.5) * 8, (r() - 0.5) * 8));
      debris.push(dyn);
      if (debris.length > MAX_DEBRIS) {
        const old = debris.shift()!;
        ph.remove(old.id);
        old.object.removeFromParent();
      }
    }
  }

  return {
    colliders,
    perches,
    herds: plan.herds,
    /** bare ground a crow can stand on: off every footprint, trail and the spawn ring */
    free: (x: number, z: number) => free(x, z, 0.3),
    /** add the triangle colliders and return the blade targets; `dropCollider` removes a smashed prop's cylinder */
    wire(physics: Physics, dropCollider: (c: Collider) => void): Target[] {
      ph = physics; drop = dropCollider;
      for (const g of statics) physics.addStatic(physics.mesh(g), _v.set(0, 0, 0), undefined, 'world'); // Jolt copies the triangles
      statics.length = 0;
      return [...(dummy ? [dummy.target] : []), ...breakables.map((b) => b.target)];
    },
    update(_t: number, dt: number, camera: THREE.PerspectiveCamera) {
      for (const l of lods) l.update(camera);
      // safety net: anything that still escapes under the terrain is dropped
      for (let k = debris.length - 1; k >= 0; k--) if (debris[k].object.position.y < -60) { ph!.remove(debris[k].id); debris[k].object.removeFromParent(); debris.splice(k, 1); }
      if (!dummy || dt === 0) return;
      // damped spring, ~1.2 Hz wobble; dt = 0 during hit-stop freezes it
      const d = dummy, K = 60, C = 4;
      d.vel.addScaledVector(d.tilt, -K * dt).multiplyScalar(Math.max(0, 1 - C * dt));
      d.tilt.addScaledVector(d.vel, dt).clampLength(0, 0.6);
      d.group.rotation.set(d.tilt.x, 0, d.tilt.y);
      if (d.flash > 0) {
        d.flash = Math.max(0, d.flash - dt * 7);
        for (const m of d.mats) m.emissive.setRGB(0.9 * d.flash, 0.75 * d.flash, 0.5 * d.flash);
      }
    },
  };
}

export type Blocks = Awaited<ReturnType<typeof buildBlocks>>;
