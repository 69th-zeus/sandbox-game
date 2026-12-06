import * as THREE from 'three/webgpu';
import { rng } from './height';
import type { Ground, RegionPlan } from './ground';
import { FLORA, FLORA_REC } from './scatter';
import { InstancedLOD, type LodPart, type LodLevel } from './lod';
import { swayPosition } from './trees';
import { loadGLTF } from '../assets';
import { painterlyFromLoaded } from '../painterly/material';
import { bus } from '../game/events';
import type { Collider } from '../game/controller';
import type { Target, Hit } from '../game/combat';
import type { Physics, Dyn } from '../physics/physics';

/**
 * Seeded world blocks: each region (ground.ts) may get a landmark (chapel / law ruin / graveyard) and a woodcutter's
 * camp on a flat pad; each seed picks a few flora kits with a few variants each, which the chunks scatter. Everything
 * comes from the contract GLBs that scripts/build-assets.mjs writes (root children "<part>", "<part>_LOD1", "<part>_LOD2";
 * base at y = 0, centred). A kit whose file is missing is skipped.
 * Kits, baked geometry, materials and one InstancedLOD per part are shared by every region for the session (M6): a
 * region that comes back into range costs no shader compile and no extra draw calls.
 */

/** a contract part: LOD nodes of the cached glTF, baked into geometry copies on first use (unused variants cost nothing) */
interface Part { nodes: THREE.Object3D[]; size: THREE.Vector3; baked?: LodPart[][]; lod?: InstancedLOD }
type Kit = Map<string, Part>;
interface LodOpts { near: number; cull: number; shadow: boolean; sway?: [number, number]; tilt?: [number, number] }
const PROP: LodOpts = { near: 16, cull: 90, shadow: true };
const BIG: LodOpts = { near: 30, cull: 110, shadow: true };
const RUIN: LodOpts = { near: 35, cull: 110, shadow: true };
const MAX_DEBRIS = 48;

function filesOf(plan: RegionPlan) {
  const files: string[] = [];
  if (plan.dummy) files.push('props/combat_dummy.glb');
  if (plan.landmark === 'chapel') files.push('landmarks/chapel.glb');
  if (plan.landmark === 'law_ruin') files.push('landmarks/law_ruin.glb');
  if (plan.landmark === 'graveyard') files.push('landmarks/tomb.glb', 'landmarks/transi.glb', 'landmarks/cross.glb');
  if (plan.camp) files.push('props/campfire.glb', 'props/log_pile.glb', 'props/cart.glb', 'props/chopping_block.glb', 'props/firewood.glb', 'props/barrel_crate.glb', 'props/old_barrel.glb', 'weapons/axe.glb');
  return files;
}

export interface RegionBlocks {
  /** cylinders for trunks, rocks, barrels (the world turns them into static bodies) */
  colliders: Collider[];
  perches: THREE.Vector3[];
  herds: THREE.Vector2[];
  /** add the triangle colliders (ruins, cart, log pile) to `group` and return the blade targets (dummy, breakables) */
  wire(physics: Physics, group: string): Target[];
  update(dt: number): void;
  /** remove the region's instances, dummy and debris objects (its physics group is cleared by the world) */
  dispose(): void;
}

interface Breakable { obj: 'barrel' | 'crate'; slot: [InstancedLOD, number]; m: THREE.Matrix4; c: Collider; alive: boolean; target: Target }
interface Dummy { group: THREE.Group; tilt: THREE.Vector2; vel: THREE.Vector2; flash: number; mats: THREE.MeshStandardNodeMaterial[]; height: number }

const _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _e = new THREE.Euler(), _v = new THREE.Vector3(), _w = new THREE.Vector3();
const _ray = new THREE.Raycaster(), _down = new THREE.Vector3(0, -1, 0), _probe = new THREE.Mesh(undefined, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));

export class BlockKits {
  readonly group = new THREE.Group();
  private kits = new Map<string, Promise<Kit | null>>();
  private loaded = new Map<string, Kit | null>();
  private mats = new Map<THREE.Material, THREE.MeshStandardNodeMaterial>();
  private lods: InstancedLOD[] = [];
  private floraSel = new Map<number, Part[]>();
  private dummy: Dummy | null = null;

  constructor() { this.group.name = 'blocks'; }

  private kit(file: string) {
    let p = this.kits.get(file);
    if (!p) {
      this.kits.set(file, (p = loadGLTF(file).then((gltf) => {
        gltf.scene.updateMatrixWorld(true);
        const kit: Kit = new Map();
        for (const node of gltf.scene.children) {
          const [, name, lod] = /^(.*?)(?:_LOD(\d))?$/.exec(node.name)!;
          const part = kit.get(name) ?? kit.set(name, { nodes: [], size: new THREE.Vector3() }).get(name)!;
          part.nodes[Number(lod ?? 0)] = node;
          if (!lod) new THREE.Box3().setFromObject(node).getSize(part.size);
        }
        return kit;
      }, (e) => {
        console.warn(`blocks: ${file} not built yet, skipped`, e);
        return null;
      }).then((kit) => { this.loaded.set(file, kit); return kit; })));
    }
    return p;
  }
  private get(file: string, name: string) { return this.loaded.get(file)?.get(name); }
  private names(file: string, re: RegExp) { return [...(this.loaded.get(file)?.keys() ?? [])].filter((n) => re.test(n)); }

  /** painterly material per source material, once per session */
  private material(src: THREE.Material, sway?: [number, number]) {
    let m = this.mats.get(src);
    if (!m) {
      m = painterlyFromLoaded(src, { rim: 0.15 });
      if (!m.alphaTest) m.side = THREE.FrontSide; // closed scans: half the raster, no double-sided shadow acne
      // no environment map in the world (main.ts puts the HDRI on the knight only): metallic texels would render black
      m.metalness = 0; m.metalnessMap = null;
      if (sway && sway[1] > 0) m.positionNode = swayPosition(sway[0], sway[1]);
      this.mats.set(src, m);
    }
    return m;
  }
  private levelsOf(part: Part, sway?: [number, number]) {
    return part.baked ??= part.nodes.filter(Boolean).map((n) => {
      const out: LodPart[] = [];
      n.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.isMesh) out.push({ geometry: mesh.geometry.clone().applyMatrix4(mesh.matrixWorld), material: this.material(mesh.material as THREE.Material, sway) });
      });
      return out;
    });
  }
  /** the part's InstancedLOD, shared by every region and chunk (created on first use) */
  private lodOf(part: Part, o: LodOpts) {
    if (!part.lod) {
      const lv = this.levelsOf(part, o.sway);
      const levels: LodLevel[] = lv.map((parts, k) => ({
        parts,
        maxDist: k === lv.length - 1 ? Infinity : o.near * (k === 0 ? 1 : 2.5),
        castShadow: o.shadow && k < (lv.length > 2 ? 2 : 1),
      }));
      part.lod = new InstancedLOD(`block.${part.nodes[0].name}`, levels, true, Math.min(o.cull, 110), 16);
      this.group.add(part.lod.group);
      this.lods.push(part.lod);
    }
    return part.lod;
  }
  private add(part: Part, x: number, y: number, z: number, yaw: number, s: number, o: LodOpts, tint: number, slots: [InstancedLOD, number][]) {
    const m = new THREE.Matrix4().compose(_p.set(x, y, z), _q.setFromEuler(_e.set(o.tilt?.[0] ?? 0, yaw, o.tilt?.[1] ?? 0, 'YXZ')), _s.setScalar(s));
    const lod = this.lodOf(part, o);
    const slot: [InstancedLOD, number] = [lod, lod.add(m, new THREE.Color(tint, tint, tint))];
    slots.push(slot);
    return { slot, m };
  }

  update(camera: THREE.Camera) { for (const l of this.lods) l.update(camera); }
  /** live block instances (stats) */
  get instances() { return this.lods.reduce((n, l) => n + l.live, 0); }

  /** load this seed's flora kits and pick their variants (a seeded shuffle per kit) */
  async setFlora(seed: number, picks: number[]) {
    await Promise.all(picks.map((i) => this.kit(FLORA[i].file)));
    this.floraSel.clear();
    for (const ki of picks) {
      const all = [...(this.loaded.get(FLORA[ki].file)?.values() ?? [])];
      if (!all.length) continue;
      const r = rng(seed + 202 + ki);
      for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
      this.floraSel.set(ki, all.slice(0, FLORA[ki].variants));
    }
  }

  /** instance flora record k of a chunk (scatter.ts FLORA_REC layout); slots and solid trunks go to the chunk's lists */
  addFlora(rec: Float64Array, k: number, ground: (x: number, z: number) => number, slots: [InstancedLOD, number][], colliders: Collider[]) {
    const o = k * FLORA_REC, ki = rec[o], pick = this.floraSel.get(ki);
    if (!pick) return;
    const f = FLORA[ki], u = rec[o + 1], part = pick[Math.min(pick.length - 1, Math.floor(u * pick.length))];
    const x = rec[o + 2], z = rec[o + 4], yaw = rec[o + 5], s = rec[o + 6];
    let y = rec[o + 3], tilt: [number, number] = [rec[o + 7], rec[o + 8]];
    if (f.file.includes('mossy_log')) { // ~3 m along model x: pitch it to the ground between its ends, like the prop logs
      const L = part.size.x * s / 2, ux = Math.cos(yaw), uz = -Math.sin(yaw);
      const y0 = ground(x - ux * L, z - uz * L), y1 = ground(x + ux * L, z + uz * L);
      y = Math.min((y0 + y1) / 2, ground(x, z)) - 0.06 * s;
      tilt = [0, Math.atan2(y1 - y0, 2 * L)];
    }
    const sway: [number, number] | undefined = f.sway ? [part.size.y, f.sway] : undefined;
    this.add(part, x, y, z, yaw, s, { near: f.near, cull: f.cull, shadow: f.shadow, sway, tilt }, 0.88 + 0.2 * ((u * 7.13) % 1), slots);
    if (f.solid) colliders.push({ x, z, r: Math.max(0.2, f.solid * Math.min(part.size.x, part.size.z) * s) });
  }

  /** the training dummy (M3): one object for the session, shown while the spawn region is loaded */
  private dummyAt(x: number, y: number, z: number) {
    const part = this.get('props/combat_dummy.glb', 'dummy');
    if (!part) return null;
    if (!this.dummy) {
      const pivot = new THREE.Group(), body = new THREE.Group(), mats: THREE.MeshStandardNodeMaterial[] = [];
      for (const lp of this.levelsOf(part)[0]) {
        const mesh = new THREE.Mesh(lp.geometry, lp.material);
        mesh.castShadow = mesh.receiveShadow = true;
        body.add(mesh);
        mats.push(lp.material as THREE.MeshStandardNodeMaterial);
      }
      pivot.add(body);
      pivot.name = 'dummy';
      this.dummy = { group: pivot, tilt: new THREE.Vector2(), vel: new THREE.Vector2(), flash: 0, mats, height: part.size.y };
    }
    const d = this.dummy;
    d.group.position.set(x, y, z);
    d.group.children[0].rotation.y = Math.atan2(-x, -z); // faces spawn
    d.tilt.set(0, 0); d.vel.set(0, 0); d.flash = 0;
    this.group.add(d.group);
    return d;
  }

  /** build a region's landmark, camp and dummy on their pads (instances in the shared LODs) */
  async region(plan: RegionPlan, ground: Ground, dropCollider: (c: Collider) => void): Promise<RegionBlocks> {
    await Promise.all(filesOf(plan).map((f) => this.kit(f)));
    const r = rng(plan.seed + 202);
    const g = (x: number, z: number) => ground.height(x, z);
    /** lowest ground under a footprint (off-pad props: the dummy, smashed pieces) */
    const lowest = (x: number, z: number, rad: number) => {
      let y = g(x, z);
      for (let a = 0; a < 8; a++) y = Math.min(y, g(x + rad * Math.cos(a * Math.PI / 4), z + rad * Math.sin(a * Math.PI / 4)));
      return y;
    };
    const slots: [InstancedLOD, number][] = [];
    const place = (part: Part, x: number, y: number, z: number, yaw: number, s: number, o: LodOpts) => this.add(part, x, y, z, yaw, s, o, 0.88 + 0.2 * r(), slots);
    const colliders: Collider[] = [];
    const statics: THREE.BufferGeometry[] = []; // world-space triangles (walk-in ruins, cart, log pile)
    const perches: THREE.Vector3[] = [];
    /** crow perch on the placed part's top surface above (x, z); no hit = no perch (wildlife tops up with ground spots) */
    const perchOn = (part: Part, m: THREE.Matrix4, x: number, z: number) => {
      _ray.set(_v.set(x, 1e3, z), _down);
      let y = -Infinity;
      for (const lp of this.levelsOf(part)[0]) {
        _probe.geometry = lp.geometry; _probe.matrixWorld.copy(m);
        y = Math.max(y, _ray.intersectObject(_probe, false)[0]?.point.y ?? -Infinity);
      }
      if (y > -Infinity) perches.push(new THREE.Vector3(x, y, z));
    };
    /** world-space copy of a part's lowest LOD for a static triangle collider */
    const staticMesh = (part: Part, m: THREE.Matrix4) => {
      const lv = this.levelsOf(part);
      for (const lp of lv[lv.length - 1]) statics.push(lp.geometry.clone().applyMatrix4(m));
    };

    // --- landmark, flush on its pad (ground.ts flattens the footprint to the pad level)
    if (plan.landmark) {
      const [x, z] = plan.landmarkAt;
      const yaw = Math.atan2(plan.cx - x, plan.cz - z) + (r() - 0.5) * 0.8; // roughly facing the region centre (spawn for region 0)
      if (plan.landmark === 'graveyard') {
        const fwd = (lx: number, lz: number): [number, number] => [x + lx * Math.cos(yaw) + lz * Math.sin(yaw), z - lx * Math.sin(yaw) + lz * Math.cos(yaw)];
        const cross = this.get('landmarks/cross.glb', 'cross'), tomb = this.get('landmarks/tomb.glb', 'tomb'), transi = this.get('landmarks/transi.glb', 'transi');
        if (cross) { const [cx, cz] = fwd(0, -2.2); const { m } = place(cross, cx, g(cx, cz) - 0.1, cz, yaw, 1, BIG); colliders.push({ x: cx, z: cz, r: 0.4, h: 3 }); perchOn(cross, m, cx, cz); }
        if (tomb) {
          const [tx, tz] = fwd(0, 0.6);
          const { m } = place(tomb, tx, g(tx, tz) - 0.05, tz, yaw + Math.PI / 2, 1, BIG);
          for (const k of [-0.6, 0, 0.6]) { const [cx, cz] = fwd(0, 0.6 + k); colliders.push({ x: cx, z: cz, r: 0.35, h: 1.6 }); } // yaw + 90: its long model X runs along local z
          perchOn(tomb, m, tx, tz);
        }
        if (transi) { const [sx, sz] = fwd(2.8, -0.6); place(transi, sx, g(sx, sz) - 0.05, sz, yaw - 0.3, 1, BIG); colliders.push({ x: sx, z: sz, r: 0.55, h: 3 }); }
      } else {
        const file = `landmarks/${plan.landmark}.glb`;
        const part = this.get(file, plan.landmark) ?? [...(this.loaded.get(file)?.values() ?? [])][0];
        if (part) {
          const { m } = place(part, x, g(x, z) - 0.15, z, yaw, 1, RUIN); // a hand's width of foundation below the pad
          staticMesh(part, m);
          perchOn(part, m, x, z);
        }
      }
    }

    // --- woodcutter's camp on its pad: fire, log pile, cart, chopping block with an axe in it, firewood, breakable barrels/crates
    const breakables: Breakable[] = [];
    if (plan.camp) {
      const [x, z] = plan.camp;
      const yaw = r() * Math.PI * 2;
      const at = (lx: number, lz: number): [number, number] => [x + lx * Math.cos(yaw) + lz * Math.sin(yaw), z - lx * Math.sin(yaw) + lz * Math.cos(yaw)];
      const put = (file: string, name: string, lx: number, lz: number, dyaw: number, o = PROP, sink = 0.03) => {
        const part = this.get(file, name);
        if (!part) return null;
        const [px, pz] = at(lx, lz);
        return { part, ...place(part, px, g(px, pz) - sink, pz, yaw + dyaw, 1, o), px, pz, rad: Math.max(part.size.x, part.size.z) / 2 };
      };
      // ponytail: stone_campfire.glb still carries a 6 m baked ground patch; use it once that is trimmed
      const fire = put('props/campfire.glb', 'campfire', 0, 0, 0);
      if (fire) colliders.push({ x: fire.px, z: fire.pz, r: fire.rad * 0.7, h: 1 });
      const pile = put('props/log_pile.glb', 'log_pile', 3.4, -1.6, Math.PI / 2 + (r() - 0.5) * 0.3);
      if (pile) { staticMesh(pile.part, pile.m); perchOn(pile.part, pile.m, pile.px, pile.pz); }
      const cart = put('props/cart.glb', 'cart', -3.6, -1.2, 0.35);
      if (cart) staticMesh(cart.part, cart.m);
      const block = put('props/chopping_block.glb', 'chopping_block', 2.0, 2.0, r() * 6);
      if (block) {
        colliders.push({ x: block.px, z: block.pz, r: block.rad * 0.8, h: 1.4 });
        perchOn(block.part, block.m, block.px, block.pz);
        const axe = this.get('weapons/axe.glb', 'axe');
        // bit buried in the top, haft rising ~35 deg: tilt X by 90+35 deg turns the bit (+Z) down and the head (+Y) low,
        // so the grip origin sits up and back from the block centre by the head distance
        if (axe) {
          const ay = yaw + 1.2, T = Math.PI / 2 + 0.6, L = axe.size.y * 0.8;
          place(axe, block.px - L * Math.sin(T) * Math.sin(ay), block.m.elements[13] + block.part.size.y - L * Math.cos(T) - 0.05, block.pz - L * Math.sin(T) * Math.cos(ay), ay, 1, { ...PROP, tilt: [T, 0] });
        }
      }
      const wood = this.names('props/firewood.glb', /^firewood_\d+$/);
      for (let k = 0; k < Math.min(5, wood.length); k++) {
        const a = r() * Math.PI * 2, d = 0.6 + 0.8 * r();
        const [px, pz] = at(2.0 + Math.cos(a) * d, 2.0 + Math.sin(a) * d);
        place(this.get('props/firewood.glb', wood[k])!, px, g(px, pz) - 0.02, pz, r() * 6, 1, PROP);
      }
      const old = put('props/old_barrel.glb', 'old_barrel', -2.2, -2.6, r() * 6);
      if (old) colliders.push({ x: old.px, z: old.pz, r: old.rad * 0.85, h: 1.6 });
      // breakables near the cart and pile
      const spots: [number, number, 'barrel' | 'crate'][] = [[-2.0, 0.4, 'barrel'], [-1.4, 1.2, 'crate'], [3.2, 0.4, 'crate'], [4.2, 0.9, 'barrel'], [-4.6, 1.1, 'crate']];
      for (const [lx, lz, obj] of spots) {
        if (r() < 0.25) continue;
        const p = put('props/barrel_crate.glb', obj, lx, lz, r() * 6, PROP, 0.01);
        if (!p) continue;
        const c: Collider = { x: p.px, z: p.pz, r: p.rad * 0.85, h: p.part.size.y + 0.6 };
        colliders.push(c);
        const y0 = p.m.elements[13];
        const b: Breakable = {
          obj, slot: p.slot, m: p.m, c, alive: true,
          target: { kind: 'prop', x: p.px, z: p.pz, y0, y1: y0 + Math.max(1.2, p.part.size.y), r: p.rad, fx: 'chips', surface: 'wood', alive: () => b.alive, hit: (h) => smash(b, h) },
        };
        breakables.push(b);
      }
    }

    // --- training dummy (M3), spawn region only: wobbles on a spring and flashes when hit
    let dummyTarget: Target | null = null;
    const d = plan.dummy ? this.dummyAt(plan.dummy[0], lowest(plan.dummy[0], plan.dummy[1], 0.4) - 0.04, plan.dummy[1]) : null;
    if (d) {
      const { x, y, z } = d.group.position;
      colliders.push({ x, z, r: 0.32, h: d.height + 0.6 });
      perches.push(new THREE.Vector3(x, y + d.height, z));
      dummyTarget = {
        kind: 'dummy', x, z, y0: y, y1: y + d.height, r: 0.35, fx: 'chips', surface: 'wood', alive: () => true,
        hit(h: Hit) {
          // spin about the horizontal axis across the blow: tilt vector (x, z) = rotation about world X and Z
          const kick = h.heavy ? 2.8 : 1.5;
          d.vel.x += h.dir.z * kick; d.vel.y -= h.dir.x * kick;
          d.flash = 1;
        },
      };
    }

    // --- smashing: drop the intact instance, its pre-broken pieces (they reassemble at the same transform) fly off
    let ph: Physics | null = null, group = '';
    const debris: Dyn[] = [];
    const removeDebris = (k: number) => {
      const old = debris.splice(k, 1)[0];
      ph?.remove(old.id);
      old.object.removeFromParent();
      old.object.traverse((o) => o.dispatchEvent({ type: 'dispose' } as never)); // frees the per-object render state; geometry/material stay shared
    };
    const smash = (b: Breakable, h: Hit) => {
      if (!b.alive || !ph) return;
      b.alive = false;
      b.slot[0].remove(b.slot[1]);
      b.slot[1] = -1; // the slot may be reused by another region: never remove it again
      dropCollider(b.c);
      h.heavy = true;
      b.m.decompose(_p, _q, _s);
      bus.emit('smash', { kind: b.obj, pos: _p });
      // on a slope the uphill pieces would spawn under the heightfield and drop through (the pre-broken pieces lie splayed
      // wider than the intact prop, hence the wider ring)
      let top = g(_p.x, _p.z);
      for (const rr of [b.c.r, b.c.r + 0.45]) for (let a = 0; a < 8; a++) top = Math.max(top, g(_p.x + rr * Math.cos(a * Math.PI / 4), _p.z + rr * Math.sin(a * Math.PI / 4)));
      _p.y = Math.max(_p.y, top) + 0.08;
      for (const name of this.names('props/barrel_crate.glb', new RegExp(`^${b.obj}_broken_\\d+$`))) {
        const part = this.get('props/barrel_crate.glb', name)!;
        const piece = new THREE.Group();
        piece.position.copy(_p); piece.quaternion.copy(_q); piece.scale.copy(_s);
        const box = new THREE.Box3();
        for (const lp of this.levelsOf(part)[0]) {
          const mesh = new THREE.Mesh(lp.geometry, lp.material);
          mesh.castShadow = true;
          piece.add(mesh);
          lp.geometry.computeBoundingBox();
          box.union(lp.geometry.boundingBox!);
        }
        this.group.add(piece);
        // collide as the piece's box, at least 12 cm on every axis: 7 cm planks and lids spinning on the heightfield sink
        // through it even with CCD (it only covers linear motion)
        const c = box.getCenter(new THREE.Vector3()).multiply(_s), e = box.getSize(new THREE.Vector3()).multiply(_s).max(_w.setScalar(0.12)).multiplyScalar(0.5);
        const pts: number[] = [];
        for (let k = 0; k < 8; k++) pts.push(c.x + (k & 1 ? e.x : -e.x), c.y + (k & 2 ? e.y : -e.y), c.z + (k & 4 ? e.z : -e.z));
        const dyn = ph.addDynamic(ph.hull(pts), piece, { mass: 3, friction: 0.8, restitution: 0.1, linearDamping: 0.1, angularDamping: 0.5, ccd: true, debris: true }, group);
        _v.copy(h.dir).multiplyScalar(2.5 + 2 * r()).add(_w.set((r() - 0.5) * 2, 1.5 + 2 * r(), (r() - 0.5) * 2));
        ph.velocity(dyn.id, _v, _w.set((r() - 0.5) * 8, (r() - 0.5) * 8, (r() - 0.5) * 8));
        debris.push(dyn);
        if (debris.length > MAX_DEBRIS) removeDebris(0);
      }
    };

    let disposed = false;
    return {
      colliders,
      perches,
      herds: plan.herds.map(([x, z]) => new THREE.Vector2(x, z)),
      wire(physics, grp) {
        ph = physics; group = grp;
        for (const geo of statics) { physics.addStatic(physics.mesh(geo), _v.set(0, 0, 0), undefined, grp); geo.dispose(); } // Jolt copies the triangles
        statics.length = 0;
        return [...(dummyTarget ? [dummyTarget] : []), ...breakables.map((b) => b.target)];
      },
      update: (dt) => {
        // safety net: anything that still escapes under the terrain is dropped
        for (let k = debris.length - 1; k >= 0; k--) if (debris[k].object.position.y < -60) removeDebris(k);
        if (!d || dt === 0) return;
        // damped spring, ~1.2 Hz wobble; dt = 0 during hit-stop freezes it
        const K = 60, C = 4;
        d.vel.addScaledVector(d.tilt, -K * dt).multiplyScalar(Math.max(0, 1 - C * dt));
        d.tilt.addScaledVector(d.vel, dt).clampLength(0, 0.6);
        d.group.rotation.set(d.tilt.x, 0, d.tilt.y);
        if (d.flash > 0) {
          d.flash = Math.max(0, d.flash - dt * 7);
          for (const m of d.mats) m.emissive.setRGB(0.9 * d.flash, 0.75 * d.flash, 0.5 * d.flash);
        }
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        for (const [lod, i] of slots) if (i >= 0) lod.remove(i);
        slots.length = 0;
        for (const b of breakables) b.slot[1] = -1;
        if (d) d.group.removeFromParent();
        ph = null; // the world clears the physics group (debris bodies included)
        for (const o of debris) { o.object.removeFromParent(); o.object.traverse((m) => m.dispatchEvent({ type: 'dispose' } as never)); }
        debris.length = 0;
        for (const geo of statics) geo.dispose();
      },
    };
  }

  /**
   * Bake every landmark + camp kit and create its LODs now (they compile on the next frame, while the game is still
   * loading): a region met later while walking then costs no bake and no shader compile. Builds each landmark once
   * far off the map and drops the instances; the shared LODs (and their pipelines) stay.
   */
  async prewarm(ground: Ground) {
    const far = 1e5;
    const base: RegionPlan = {
      rx: 0, rz: 0, cx: far, cz: far, seed: 1, landmark: null, landmarkAt: [far, far], camp: [far + 40, far], dummy: null,
      herds: [], reserved: [], pads: [],
    };
    for (const landmark of ['chapel', 'law_ruin', 'graveyard'] as const) (await this.region({ ...base, landmark }, ground, () => {})).dispose();
  }

  dispose() {
    this.group.removeFromParent();
    for (const l of this.lods) l.dispose();
  }
}
