import * as THREE from 'three/webgpu';
import { CHUNK, REGION, createGround, regionOf, key2, type Ground, type RegionPlan } from './ground';
import { N, TREE, PROP, FLORA_REC, floraPicks, felledSplit, type ChunkData } from './scatter';
import { terrainMaterial, terrainMesh, fillTerrain } from './terrain';
import { loadFirs, treeLods, BIG, type Fir, type TreeRef } from './trees';
import { loadProps, type Props } from './props';
import { buildGrass } from './grass';
import { buildFlowers } from './flowers';
import { buildFireflies } from './fireflies';
import { BlockKits, type RegionBlocks } from './blocks';
import { Felling, disposeObject } from './felling';
import { buildWildlife, type Wildlife } from './wildlife';
import type { InstancedLOD, ChunkBuffer } from './lod';
import type { Physics } from '../physics/physics';
import type { Combat, Target } from '../game/combat';
import type { Collider } from '../game/controller';

/** chunk rings (Chebyshev, in chunks): loaded, dropped past (hysteresis), grass + fireflies */
const RING = 3, DROP = 4, NEAR_RING = 2;
const MAX_INFLIGHT = 2; // worker requests queued at once: small, so the order follows the knight
const HASH = 8; // m, collider hash cell
const POOL = 12; // spare terrain meshes kept for reuse

interface Chunk {
  cx: number; cz: number;
  /** physics group: heightfield, trunk / rock cylinders, stumps, falling tops */
  group: string;
  mesh: THREE.Mesh;
  slots: [InstancedLOD, number][];
  trees: TreeRef[];
  stumps: THREE.Object3D[];
  colliders: Collider[];
  targets: Target[];
  grass: Float32Array[]; flowers: Float32Array[]; fireflies: Float32Array[];
}
interface Region { group: string; blocks: RegionBlocks | null; wildlife: Wildlife | null; targets: Target[]; dead: boolean }

export interface WorldOptions {
  physics: Physics;
  combat: Combat;
  /** where the first ring is built (copied); update(..., player) keeps it current */
  player: THREE.Vector3;
  seed: number;
}

const _v = new THREE.Vector3(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _e = new THREE.Euler();
const _near: Collider[] = [], NONE: Collider[] = [];

/** build the streaming world around `o.player` and wait until the full 7x7 ring and its regions are in */
export async function createWorld(scene: THREE.Scene, o: WorldOptions) {
  const w = new World(scene, o);
  await w.init(o.seed);
  return w;
}

/**
 * Infinite seeded forest (M6): 32 m chunks built off the main thread (chunk-worker.ts), a 7x7 ring around the knight
 * loaded nearest-first and finalized at most one per frame, dropped past 4 chunks. Instances go into InstancedLODs
 * shared by all chunks; each chunk / region owns a physics group, its colliders and combat targets. Landmarks, camps
 * and herds are planned per 160 m region (ground.ts) and built when the region comes into range. Felled trees are
 * remembered for the session and come back as stumps.
 */
export class World {
  readonly root = new THREE.Group();
  seed = 0;
  private g!: Ground;
  private physics: Physics;
  private combat: Combat;
  /** the knight's feet as of the last update(): ring centre, felling direction, the wildlife's threat (live reference) */
  readonly player = new THREE.Vector3();
  private firs!: Fir[];
  private treeLods!: InstancedLOD[];
  private props!: Props;
  private terrainMat!: THREE.Material;
  private grass!: ChunkBuffer;
  private flowers!: ChunkBuffer;
  private fireflies!: ChunkBuffer;
  private kits = new BlockKits();
  private felling!: Felling;
  private worker!: Worker;
  private gen = 0;
  private chunks = new Map<number, Chunk>();
  private inflight = new Set<number>();
  private ready: ChunkData[] = [];
  private wake: (() => void) | null = null;
  private wanted: [number, number][] = [];
  private pool: THREE.Mesh[] = [];
  private regions = new Map<number, Region>();
  private regionLoads = 0;
  private regionsDirty = true;
  private felled = new Set<number>();
  private bodyOf = new Map<Collider, ReturnType<Physics['addStatic']>>();
  private hash = new Map<number, Collider[]>();
  private pcx = NaN;
  private pcz = NaN;
  private nearDirty = true;
  private flowersDirty = true;
  private physicsDirty = false;
  private lastOpt = 0;
  private ms = { last: 0, max: 0 };

  /** final ground height (m) at world (x, z): fbm + landmark / camp pads; the same function the worker uses */
  readonly ground = (x: number, z: number) => this.g.height(x, z);

  /** the region herds and crows behind one Wildlife (main.ts updates and alarms it like the old single instance) */
  readonly wildlife: Wildlife = {
    group: new THREE.Group(),
    update: (t, dt, camera) => { for (const r of this.regions.values()) r.wildlife?.update(t, dt, camera); },
    alarm: (pos, radius) => { for (const r of this.regions.values()) r.wildlife?.alarm(pos, radius); },
    dispose: () => {},
  };

  constructor(private scene: THREE.Scene, o: WorldOptions) {
    this.physics = o.physics;
    this.combat = o.combat;
    this.player.copy(o.player);
    this.root.name = 'world';
  }

  async init(seed: number) {
    this.scene.add(this.root);
    const [firs, props, mat] = await Promise.all([loadFirs(), loadProps(this.root), terrainMaterial()]);
    this.firs = firs; this.props = props; this.terrainMat = mat;
    this.treeLods = treeLods(firs);
    for (const l of this.treeLods) this.root.add(l.group);
    this.root.add(this.kits.group);
    this.grass = buildGrass(this.root);
    this.flowers = buildFlowers(this.root);
    this.fireflies = buildFireflies(this.root);
    this.felling = new Felling(this.root, this.physics, firs, this.treeLods, (c) => this.dropCollider(c));
    this.worker = new Worker(new URL('./chunk-worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent<ChunkData>) => {
      const d = e.data;
      if (d.gen !== this.gen) return; // a request from before the last reseed
      this.inflight.delete(key2(d.cx, d.cz));
      this.ready.push(d);
      this.wake?.();
    };
    this.worker.onerror = (e) => { // a chunk that throws stays a hole; don't hang the loader on it
      console.error('chunk worker:', e.message);
      this.inflight.clear();
      this.wake?.();
    };
    await this.start(seed);
    await this.kits.prewarm(this.g);
  }

  /** new seed: worker, flora kits, then everything around the knight (no time slicing: the caller shows a busy state) */
  private async start(seed: number) {
    this.seed = seed;
    this.g = createGround(seed);
    this.gen++;
    this.inflight.clear();
    this.ready.length = 0;
    this.pcx = this.pcz = NaN;
    const flora = floraPicks(seed);
    await this.kits.setFlora(seed, flora);
    this.worker.postMessage({ type: 'init', init: { seed, gen: this.gen, firs: this.firs.map(({ reach, trunk, height }) => ({ reach, trunk, height })), flora } });
    this.retarget();
    this.pump(Infinity);
    while (this.inflight.size || this.ready.length) {
      if (!this.ready.length) await new Promise<void>((r) => (this.wake = () => { this.wake = null; r(); }));
      for (const d of this.ready.splice(0)) this.finalize(d);
    }
    await Promise.all(this.syncRegions(Infinity));
    this.refresh();
    this.physics.optimize();
  }

  /** swap the world for another seed, rebuilt around spawn (the caller puts the knight there afterwards) */
  async reset(seed: number) {
    this.unloadAll();
    this.felled.clear();
    this.player.set(0, 0, 0);
    await this.start(seed);
  }

  /** per frame: stream (<= 1 chunk finalized), regions, instance buffers, LODs, dummy + debris */
  update(_t: number, dt: number, camera: THREE.Camera, player?: THREE.Vector3) {
    if (player) this.player.copy(player);
    this.retarget();
    this.pump(MAX_INFLIGHT);
    if (this.ready.length) {
      let best = 0;
      for (let i = 1; i < this.ready.length; i++) if (this.cheb(this.ready[i].cx, this.ready[i].cz) < this.cheb(this.ready[best].cx, this.ready[best].cz)) best = i;
      const t0 = performance.now();
      this.finalize(this.ready.splice(best, 1)[0]);
      this.ms.last = performance.now() - t0;
      this.ms.max = Math.max(this.ms.max, this.ms.last);
    }
    if (this.regionsDirty && !this.regionLoads) this.syncRegions(1);
    this.refresh();
    // ponytail: one broadphase rebuild once streaming settles (>= 2 s apart); Jolt copes with the unoptimised tree meanwhile
    if (this.physicsDirty && !this.inflight.size && !this.ready.length && !this.regionLoads && performance.now() - this.lastOpt > 2000) {
      this.physics.optimize();
      this.physicsDirty = false;
      this.lastOpt = performance.now();
    }
    for (const l of this.treeLods) l.update(camera);
    for (const l of this.props.lods) l.update(camera);
    this.kits.update(camera);
    for (const r of this.regions.values()) r.blocks?.update(dt);
  }

  /** static trunk / rock / prop cylinders within r of (x, z) (enemies steer around them); reuses `out` */
  collidersNear(x: number, z: number, r: number, out: Collider[] = []) {
    out.length = 0;
    const pad = r + 2; // + the widest collider radius (boulders, camp props)
    for (let i = Math.floor((x - pad) / HASH); i <= Math.floor((x + pad) / HASH); i++) {
      for (let j = Math.floor((z - pad) / HASH); j <= Math.floor((z + pad) / HASH); j++) {
        for (const c of this.hash.get(key2(i, j)) ?? NONE) if (Math.hypot(c.x - x, c.z - z) < r + c.r) out.push(c);
      }
    }
    return out;
  }

  /** debug numbers for dbg.world.stats() */
  stats() {
    const live = (ls: InstancedLOD[]) => ls.reduce((n, l) => n + l.live, 0);
    return {
      seed: this.seed, chunks: this.chunks.size, inflight: this.inflight.size, ready: this.ready.length, regions: this.regions.size,
      felled: this.felled.size, trees: live(this.treeLods), props: live(this.props.lods), blocks: this.kits.instances,
      grass: this.grass.count, flowers: this.flowers.count, fireflies: this.fireflies.count, colliders: this.bodyOf.size,
      finalizeMs: +this.ms.last.toFixed(2), finalizeMaxMs: +this.ms.max.toFixed(2), centre: [this.pcx, this.pcz],
    };
  }

  dispose() {
    this.unloadAll();
    this.worker.terminate();
    this.felling.dispose();
    this.kits.dispose();
    for (const l of [...this.treeLods, ...this.props.lods]) l.dispose();
    for (const m of this.pool) m.geometry.dispose();
    this.root.removeFromParent();
  }

  // ------------------------------------------------------------------ chunks

  private cheb(cx: number, cz: number) { return Math.max(Math.abs(cx - this.pcx), Math.abs(cz - this.pcz)); }

  /** the knight changed chunk: re-sort the wanted ring, drop what fell out of the hysteresis ring */
  private retarget() {
    const pcx = Math.floor(this.player.x / CHUNK), pcz = Math.floor(this.player.z / CHUNK);
    if (pcx === this.pcx && pcz === this.pcz) return;
    this.pcx = pcx; this.pcz = pcz;
    this.wanted.length = 0;
    for (let i = -RING; i <= RING; i++) for (let j = -RING; j <= RING; j++) this.wanted.push([pcx + i, pcz + j]);
    const px = this.player.x / CHUNK - 0.5, pz = this.player.z / CHUNK - 0.5;
    this.wanted.sort((a, b) => (a[0] - px) ** 2 + (a[1] - pz) ** 2 - (b[0] - px) ** 2 - (b[1] - pz) ** 2);
    for (const c of [...this.chunks.values()]) if (this.cheb(c.cx, c.cz) > DROP) this.unload(c);
    this.ready = this.ready.filter((d) => this.cheb(d.cx, d.cz) <= DROP);
    this.nearDirty = this.flowersDirty = this.regionsDirty = true;
  }

  /** request missing ring chunks, nearest first, keeping at most `max` in flight */
  private pump(max: number) {
    for (const [cx, cz] of this.wanted) {
      if (this.inflight.size >= max) return;
      const k = key2(cx, cz);
      if (this.chunks.has(k) || this.inflight.has(k) || this.ready.some((d) => d.cx === cx && d.cz === cz)) continue;
      this.inflight.add(k);
      this.worker.postMessage({ type: 'chunk', cx, cz });
    }
  }

  /** GPU objects, bodies, colliders and targets for one worker-built chunk (~1-3 ms) */
  private finalize(d: ChunkData) {
    const k = key2(d.cx, d.cz);
    if (this.chunks.has(k) || this.cheb(d.cx, d.cz) > DROP) return;
    const group = `chunk ${d.cx},${d.cz}`;
    const mesh = this.pool.pop() ?? terrainMesh(this.terrainMat);
    fillTerrain(mesh, d);
    this.root.add(mesh);
    this.physics.heightfield(d.hf, N, d.cx * CHUNK, d.cz * CHUNK, CHUNK, group);
    const c: Chunk = {
      cx: d.cx, cz: d.cz, group, mesh, slots: [], trees: [], stumps: [], colliders: [], targets: [],
      grass: [d.grassM, d.grassR], flowers: [d.flowerM, d.flowerP], fireflies: [d.fireB, d.fireR],
    };
    const { alive, stumps } = felledSplit(d.trees, this.felled);
    for (const i of alive) this.addTree(c, d.trees, i, false);
    for (const i of stumps) this.addTree(c, d.trees, i, true);
    for (let i = 0; i < d.props.length / PROP; i++) this.props.add(d.props, i, c.slots, c.colliders);
    for (let i = 0; i < d.flora.length / FLORA_REC; i++) this.kits.addFlora(d.flora, i, this.ground, c.slots, c.colliders);
    for (const col of c.colliders) this.addCollider(col, group);
    this.chunks.set(k, c);
    const ring = this.cheb(d.cx, d.cz);
    if (ring <= NEAR_RING) this.nearDirty = true;
    if (ring <= RING) this.flowersDirty = true;
    this.physicsDirty = true;
  }

  /** tree record k: a sapling instance, a standing big fir (instance + collider + blade target), or a remembered stump */
  private addTree(c: Chunk, rec: Float64Array, k: number, stump: boolean) {
    const o = k * TREE, vi = rec[o], x = rec[o + 2], y = rec[o + 3], z = rec[o + 4], s = rec[o + 8];
    const m = new THREE.Matrix4().compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rec[o + 5], rec[o + 6], rec[o + 7])), _s.set(s, rec[o + 9], s));
    const color = new THREE.Color(rec[o + 10], rec[o + 11], rec[o + 12]);
    const lod = this.treeLods[vi];
    if (vi >= BIG) { c.slots.push([lod, lod.add(m, color)]); return; }
    const fir = this.firs[vi];
    const t: TreeRef = {
      vi, i: -1, id: rec[o + 1], group: c.group, x, z, y, r: fir.trunk * s, height: fir.height * rec[o + 9], m,
      collider: { x, z, r: (fir.trunk * 1.15 + 0.05) * s }, hp: 3, alive: !stump, // slightly generous
    };
    c.trees.push(t);
    if (stump) { c.stumps.push(this.felling.stump(t)); return; }
    t.i = lod.add(m, color);
    c.colliders.push(t.collider);
    // a standing fir as a blade target: chops and heavy blows take 1 hp, other swings 0.4; the last blow fells it
    const target: Target = {
      kind: 'tree', x, z, y0: y, y1: y + 2.6, r: t.r, fx: 'chips', surface: 'wood',
      alive: () => t.alive,
      hit: (h) => {
        t.hp -= h.strike.kind === 'chop' || h.heavy ? 1 : 0.4;
        if (t.hp > 0 || !t.alive) return;
        h.heavy = true; h.hitstop = 0.13; h.shake = 0.65;
        const away = new THREE.Vector3(x - this.player.x, 0, z - this.player.z).normalize();
        this.felled.add(t.id);
        c.stumps.push(this.felling.fell(t, away.addScaledVector(h.dir, 0.5).normalize()));
      },
    };
    c.targets.push(target);
    this.combat.add(target);
  }

  private addCollider(c: Collider, group: string) {
    this.bodyOf.set(c, this.physics.addStatic(this.physics.cylinder(c.h ?? 6, c.r), _v.set(c.x, this.ground(c.x, c.z) - 0.6, c.z), undefined, group));
    const k = key2(Math.floor(c.x / HASH), Math.floor(c.z / HASH));
    (this.hash.get(k) ?? this.hash.set(k, []).get(k)!).push(c);
  }
  /** off the hash (its body goes with the group, or was removed by dropCollider) */
  private forget(c: Collider) {
    const k = key2(Math.floor(c.x / HASH), Math.floor(c.z / HASH)), l = this.hash.get(k);
    const i = l ? l.indexOf(c) : -1;
    if (i >= 0) { l!.splice(i, 1); if (!l!.length) this.hash.delete(k); } // empty cells go: the map grows with distance explored otherwise
    this.bodyOf.delete(c);
  }
  /** a felled tree's or smashed prop's cylinder leaves the physics world */
  private dropCollider(c: Collider) {
    const id = this.bodyOf.get(c);
    if (id) this.physics.remove(id);
    this.forget(c);
  }

  private unload(c: Chunk) {
    this.chunks.delete(key2(c.cx, c.cz));
    c.mesh.removeFromParent();
    if (this.pool.length < POOL) this.pool.push(c.mesh); else c.mesh.geometry.dispose();
    for (const [lod, i] of c.slots) lod.remove(i);
    for (const t of c.trees) { t.alive = false; if (t.i >= 0) this.treeLods[t.vi].remove(t.i); t.i = -1; }
    for (const s of c.stumps) disposeObject(s);
    this.felling.drop(c.group); // its falling tops
    this.physics.clear(c.group);
    for (const col of c.colliders) this.forget(col);
    for (const t of c.targets) this.combat.remove(t);
    this.nearDirty = this.flowersDirty = true;
  }

  private unloadAll() {
    for (const c of [...this.chunks.values()]) this.unload(c);
    for (const [k, r] of [...this.regions]) this.unloadRegion(k, r);
    this.ready.length = 0;
    this.felling.drop();
  }

  /** grass + fireflies of the 5x5 chunks and flowers of the 7x7, nearest chunk first */
  private refresh() {
    if (!this.nearDirty && !this.flowersDirty) return;
    const list = [...this.chunks.values()].filter((c) => this.cheb(c.cx, c.cz) <= RING);
    const px = this.player.x / CHUNK - 0.5, pz = this.player.z / CHUNK - 0.5;
    list.sort((a, b) => (a.cx - px) ** 2 + (a.cz - pz) ** 2 - (b.cx - px) ** 2 - (b.cz - pz) ** 2);
    if (this.nearDirty) {
      const near = list.filter((c) => this.cheb(c.cx, c.cz) <= NEAR_RING);
      this.grass.fill(near.map((c) => c.grass));
      this.fireflies.fill(near.map((c) => c.fireflies));
    }
    if (this.flowersDirty) this.flowers.fill(list.map((c) => c.flowers));
    this.nearDirty = this.flowersDirty = false;
  }

  // ------------------------------------------------------------------ regions (landmark, camp, dummy, wildlife)

  /** regions touching the loaded ring load (at most `max` new ones), regions past the drop ring go */
  private syncRegions(max: number) {
    this.regionsDirty = false;
    const span = (r: number, f: (rx: number, rz: number) => void) => {
      for (let rx = regionOf((this.pcx - r) * CHUNK); rx <= regionOf((this.pcx + r + 1) * CHUNK - 1e-6); rx++)
        for (let rz = regionOf((this.pcz - r) * CHUNK); rz <= regionOf((this.pcz + r + 1) * CHUNK - 1e-6); rz++) f(rx, rz);
    };
    const keep = new Set<number>();
    span(DROP, (rx, rz) => keep.add(key2(rx, rz)));
    for (const [k, r] of [...this.regions]) if (!keep.has(k)) this.unloadRegion(k, r);
    const loads: Promise<void>[] = [];
    span(RING, (rx, rz) => {
      if (loads.length < max && !this.regions.has(key2(rx, rz))) loads.push(this.loadRegion(rx, rz));
    });
    return loads;
  }

  private async loadRegion(rx: number, rz: number) {
    const gen = this.gen, k = key2(rx, rz), plan = this.g.plan(rx, rz), group = `region ${rx},${rz}`;
    const region: Region = { group, blocks: null, wildlife: null, targets: [], dead: false };
    this.regions.set(k, region);
    this.regionLoads++;
    try {
      const blocks = await this.kits.region(plan, this.g, (c) => this.dropCollider(c));
      if (region.dead || gen !== this.gen) { blocks.dispose(); return; }
      region.blocks = blocks;
      for (const c of blocks.colliders) this.addCollider(c, group);
      region.targets = blocks.wire(this.physics, group);
      for (const t of region.targets) this.combat.add(t);
      this.physicsDirty = true;
      // `combat` + `home` are the wildlife agent's new options (killable animals that keep to their region)
      const opts = {
        seed: plan.seed, ground: this.ground, perches: blocks.perches, herds: blocks.herds, player: this.player,
        free: (x: number, z: number) => this.freeGround(x, z, plan), combat: this.combat, home: { x: plan.cx, z: plan.cz, r: REGION / 2 - 8 },
      };
      const wl = await buildWildlife(this.scene, opts);
      if (region.dead || gen !== this.gen) { wl.dispose(); return; }
      region.wildlife = wl;
    } catch (e) {
      console.error(`world: region ${rx},${rz} failed`, e);
    } finally {
      this.regionLoads--;
      this.regionsDirty = true;
    }
  }

  private unloadRegion(k: number, r: Region) {
    r.dead = true;
    this.regions.delete(k);
    r.wildlife?.dispose();
    r.blocks?.dispose();
    this.physics.clear(r.group);
    for (const c of r.blocks?.colliders ?? []) this.forget(c);
    for (const t of r.targets) this.combat.remove(t);
  }

  /** bare ground a crow can stand on: off trails, the spawn ring, footprints and every collider */
  private freeGround(x: number, z: number, plan: RegionPlan) {
    return this.g.trail(x, z) < 0.3 && Math.hypot(x, z) > 7
      && !plan.reserved.some((c) => Math.hypot(c.x - x, c.z - z) < c.r + 0.3)
      && !this.collidersNear(x, z, 0.3, _near).length;
  }
}
