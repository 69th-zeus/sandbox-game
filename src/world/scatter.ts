import { createNoise2D } from 'simplex-noise';
import { rng, hash2 } from './height';
import { CHUNK, REGION, CLEARING, smooth01, regionOf, createGround, type Ground, type Circle } from './ground';

/**
 * Everything one 32 m chunk needs, computed from (seed, cx, cz) alone (M6). Pure: the chunk worker runs it off the
 * main thread and returns typed arrays; the main thread only builds GPU objects and physics bodies from them.
 * Scatter is per world-grid cell (hash2), so chunks agree across their borders and come back identical after a reload.
 */

/** terrain + physics samples per chunk side (0.667 m spacing); border rows are shared bit-exactly with the neighbours */
export const N = 49;
const STEP = CHUNK / (N - 1);
const CELL = 4.5, SAPLING_CELL = 3, BIG = 6; // fir.glb trees 1-6 are full trees, 7-9 saplings
const GRASS_CELL = 0.75, NEAR_R = 24, NEAR_CELL = 0.42; // denser grass carpet around spawn (the M1 hero frame)
const PER_CHUNK = (CHUNK * CHUNK) / (160 * 160); // M4 counts were per 160 m patch

/** fir variant sizes in model metres (measured from fir.glb on the main thread) */
export interface FirInfo { reach: number; trunk: number; height: number }

type Where = 'clearing' | 'edge' | 'forest' | 'trunks';
export interface Flora {
  file: string; chance: number; count: number; variants: number;
  /** instances per patch (clumps) */
  patch: number; scale: [number, number];
  /** LOD0 distance and cull distance (m) */
  near: number; cull: number;
  shadow: boolean; sway: number; where: Where;
  /** trunk collider radius per metre of part width (dead firs, logs) */
  solid?: number;
}
/** flora kits; `count` is per 160 m (scaled per chunk) */
export const FLORA: Flora[] = [
  { file: 'flora/bushes.glb', chance: 1, count: 130, variants: 3, patch: 1, scale: [0.8, 1.3], near: 14, cull: 80, shadow: true, sway: 0.05, where: 'edge' },
  { file: 'flora/grass_tufts.glb', chance: 0.4, count: 360, variants: 3, patch: 5, scale: [0.8, 1.4], near: 10, cull: 45, shadow: false, sway: 0.1, where: 'clearing' },
  { file: 'flora/male_fern.glb', chance: 0.6, count: 220, variants: 2, patch: 3, scale: [0.8, 1.3], near: 10, cull: 55, shadow: true, sway: 0.08, where: 'forest' },
  { file: 'flora/gentian.glb', chance: 0.5, count: 200, variants: 2, patch: 6, scale: [0.8, 1.2], near: 8, cull: 40, shadow: false, sway: 0.06, where: 'clearing' },
  { file: 'flora/lungwort.glb', chance: 0.5, count: 160, variants: 2, patch: 5, scale: [0.8, 1.2], near: 8, cull: 40, shadow: false, sway: 0.06, where: 'edge' },
  { file: 'flora/fly_agaric.glb', chance: 0.7, count: 80, variants: 2, patch: 3, scale: [0.8, 1.3], near: 6, cull: 30, shadow: false, sway: 0, where: 'trunks' },
  { file: 'trees/dead_firs.glb', chance: 0.5, count: 22, variants: 3, patch: 1, scale: [0.9, 1.15], near: 20, cull: 110, shadow: true, sway: 0, where: 'edge', solid: 0.08 },
  { file: 'props/mossy_log.glb', chance: 0.6, count: 8, variants: 1, patch: 1, scale: [0.9, 1.2], near: 18, cull: 90, shadow: true, sway: 0, where: 'forest' },
];
/** the flora kits this seed uses (indices into FLORA): new seeds give different places, not just different noise */
export function floraPicks(seed: number) {
  const r = rng(seed + 303);
  return FLORA.flatMap((f, i) => (r() < f.chance ? [i] : []));
}

export interface ChunkInit { seed: number; gen: number; firs: FirInfo[]; flora: number[] }

/** record strides (Float64Array): see buildChunk for the field order */
export const TREE = 13, PROP = 13, FLORA_REC = 9;
export const PROP_ROCK = 0, PROP_STUMP = 1, PROP_LOG = 2, PROP_FERN = 3;

export interface ChunkData {
  gen: number; cx: number; cz: number;
  /** N*N grid, row j = z: chunk-local position xyz, world normal, splat weights (grass, forest floor, dirt), tone */
  pos: Float32Array; nrm: Float32Array; splat: Float32Array; tone: Float32Array;
  /** N*N heights for the Jolt heightfield (same grid as the render mesh) */
  hf: Float32Array;
  /** [vi, id (-1 = sapling), x, y, z, rx, ry, rz, s, sy, r, g, b] */
  trees: Float64Array;
  /** [set, u (variant 0..1), x, y, z, rx, ry, rz, size (rock: diameter, else scale), syf, r, g, b] */
  props: Float64Array;
  /** [FLORA index, u (variant 0..1), x, y, z, yaw, s, tiltX, tiltZ] */
  flora: Float64Array;
  /** grass: instance matrices (16) + roots (xyz, height); flowers: matrices + pulse phase; fireflies: base (xyz, size) + randoms */
  grassM: Float32Array; grassR: Float32Array; flowerM: Float32Array; flowerP: Float32Array; fireB: Float32Array; fireR: Float32Array;
}

/** a standing big fir's session-stable id: its scatter cell */
export const treeId = (gx: number, gz: number) => (gx + 1048576) * 2097152 + (gz + 1048576);
const seedOf = (seed: number, i: number, j: number, salt: number) => Math.floor(hash2(i, j, seed + salt) * 4294967296);

/** column-major TRS with an XYZ Euler, as THREE.Matrix4.compose(p, quaternion(euler), s) */
function compose(out: number[], x: number, y: number, z: number, rx: number, ry: number, rz: number, sx: number, sy: number, sz: number) {
  const a = Math.cos(rx), b = Math.sin(rx), c = Math.cos(ry), d = Math.sin(ry), e = Math.cos(rz), f = Math.sin(rz);
  const ae = a * e, af = a * f, be = b * e, bf = b * f;
  out.push(
    c * e * sx, (af + be * d) * sx, (bf - ae * d) * sx, 0,
    -c * f * sy, (ae - bf * d) * sy, (be + af * d) * sy, 0,
    d * sz, -b * c * sz, a * c * sz, 0,
    x, y, z, 1,
  );
}

interface Cand { vi: number; x: number; z: number; s: number; r: number; prio: number; cr: () => number }

export function buildChunk(g: Ground, cx: number, cz: number, init: ChunkInit): ChunkData {
  const seed = g.seed, firs = init.firs;
  const x0 = cx * CHUNK, z0 = cz * CHUNK;
  const ground = g.height, field = g.field, trail = g.trail;
  const inside = (x: number, z: number) => x >= x0 && x < x0 + CHUNK && z >= z0 && z < z0 + CHUNK;
  const slopeOk = (x: number, z: number) => Math.hypot(ground(x + 1, z) - ground(x - 1, z), ground(x, z + 1) - ground(x, z - 1)) / 2 <= 0.45;

  // reserved footprints (landmark / camp / dummy) of the regions this chunk touches (a chunk spans at most 2x2 regions).
  // A footprint never leaves its region, so the per-point test only asks the point's own region: exact for any chunk.
  const reserved: Circle[] = [];
  for (const rx of new Set([regionOf(x0), regionOf(x0 + CHUNK - 1e-6)])) for (const rz of new Set([regionOf(z0), regionOf(z0 + CHUNK - 1e-6)])) reserved.push(...g.plan(rx, rz).reserved);
  const reservedHit = (x: number, z: number, pad: number) => g.plan(regionOf(x), regionOf(z)).reserved.some((o) => Math.hypot(o.x - x, o.z - z) < o.r + pad);

  // --- terrain: heights on an (N+2)^2 grid (one ring outside for normals), splat + tone per vertex
  const M = N + 2;
  const hh = new Float32Array(M * M);
  for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) hh[j * M + i] = ground(x0 + ((i - 1) * CHUNK) / (N - 1), z0 + ((j - 1) * CHUNK) / (N - 1));
  const pos = new Float32Array(N * N * 3), nrm = new Float32Array(N * N * 3), splat = new Float32Array(N * N * 3), tone = new Float32Array(N * N * 2), hf = new Float32Array(N * N);
  const patch = patchNoise(seed);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const v = j * N + i, lx = (i * CHUNK) / (N - 1), lz = (j * CHUNK) / (N - 1), x = x0 + lx, z = z0 + lz;
    const y = hh[(j + 1) * M + i + 1];
    pos[v * 3] = lx; pos[v * 3 + 1] = y; pos[v * 3 + 2] = lz;
    hf[v] = y;
    const dx = hh[(j + 1) * M + i + 2] - hh[(j + 1) * M + i], dz = hh[(j + 2) * M + i + 1] - hh[j * M + i + 1];
    const l = Math.hypot(dx, 2 * STEP, dz);
    nrm[v * 3] = -dx / l; nrm[v * 3 + 1] = (2 * STEP) / l; nrm[v * 3 + 2] = -dz / l;
    const f = 0.75 * smooth01((field.forestAt(x, z) - 0.45) / 0.4); // forest floor under dense canopy
    const d = Math.max(0.6 * smooth01((1 - nrm[v * 3 + 1] - 0.12) / 0.2), 0.85 * trail(x, z)); // only steep banks go bare
    splat[v * 3] = (1 - f) * (1 - d); splat[v * 3 + 1] = f * (1 - d); splat[v * 3 + 2] = d;
    tone[v * 2] = smooth01(patch(x * 0.04, z * 0.04) + 0.5);
    tone[v * 2 + 1] = 0.88 + 0.24 * (patch(x * 0.25 + 50, z * 0.25) * 0.5 + 0.5);
  }

  // --- trees: one candidate per world cell. Big firs: a pure accept test per cell, and of two candidates whose trunks
  // would touch the higher-priority one wins, so the result never depends on which chunk asked first.
  const raw = new Map<number, Cand | null>();
  const rawBig = (gx: number, gz: number) => {
    const k = treeId(gx, gz);
    if (raw.has(k)) return raw.get(k)!;
    const cr = rng(seedOf(seed, gx, gz, 11));
    const x = (gx + 0.1 + 0.8 * cr()) * CELL, z = (gz + 0.1 + 0.8 * cr()) * CELL;
    const f = field.forestAt(x, z);
    // tall firs (1-3) favour dense forest, smaller ones (4-6) the glade edges; scale 1.1-1.7 -> 12-15 m canopy
    const vi = (cr() < 0.75 * smooth01((f - 0.4) / 0.4) ? 0 : 3) + Math.floor(cr() * 3), s = 1.1 + 0.6 * cr();
    const crownGap = Math.hypot(x, z) - firs[vi].reach * s - CLEARING;
    let c: Cand | null = null;
    if (cr() < smooth01((f - 0.35) / 0.35) * smooth01(crownGap / 6) * (1 - trail(x, z)) && slopeOk(x, z) && !reservedHit(x, z, firs[vi].reach * s * 0.6)) {
      c = { vi, x, z, s, r: (firs[vi].trunk * 1.15 + 0.05) * s, prio: hash2(gx, gz, seed + 12), cr };
    }
    raw.set(k, c);
    return c;
  };
  const fin = new Map<number, Cand | null>();
  const big = (gx: number, gz: number) => {
    const k = treeId(gx, gz);
    if (fin.has(k)) return fin.get(k)!;
    let c = rawBig(gx, gz);
    for (let dx = -1; dx <= 1 && c; dx++) for (let dz = -1; dz <= 1 && c; dz++) {
      const n = (dx || dz) ? rawBig(gx + dx, gz + dz) : null;
      if (n && n.prio > c.prio && Math.hypot(n.x - c.x, n.z - c.z) < n.r + c.r + 0.6) c = null;
    }
    fin.set(k, c);
    return c;
  };
  const cells = (cell: number, margin: number, fn: (gx: number, gz: number) => void) => {
    for (let gx = Math.floor((x0 - margin) / cell); gx <= Math.floor((x0 + CHUNK + margin) / cell); gx++)
      for (let gz = Math.floor((z0 - margin) / cell); gz <= Math.floor((z0 + CHUNK + margin) / cell); gz++) fn(gx, gz);
  };
  const trees: number[] = [];
  const trunks: Circle[] = []; // big-fir colliders in and just around the chunk: props and flora keep off them
  const putTree = (vi: number, id: number, x: number, z: number, s: number, cr: () => number) => {
    const rx = (cr() - 0.5) * 0.08, ry = cr() * Math.PI * 2, rz = (cr() - 0.5) * 0.08, sy = s * (0.9 + 0.2 * cr());
    const v = 0.82 + 0.2 * cr(), w = cr(); // subtle per-tree tint (instanceColor multiplies diffuse): value 0.82..1.02, warm..cool
    trees.push(vi, id, x, ground(x, z) - 0.12 * s, z, rx, ry, rz, s, sy, v * (0.93 + 0.12 * w), v, v * (1 - 0.12 * w));
  };
  cells(CELL, 3, (gx, gz) => {
    const c = big(gx, gz);
    if (!c) return;
    trunks.push({ x: c.x, z: c.z, r: c.r });
    if (inside(c.x, c.z)) putTree(c.vi, treeId(gx, gz), c.x, c.z, c.s, c.cr);
  });
  // understory saplings (7-9): denser grid, also at forest edges, no collider, keep off the big trunks
  cells(SAPLING_CELL, 0, (gx, gz) => {
    const cr = rng(seedOf(seed, gx, gz, 13));
    const x = (gx + 0.1 + 0.8 * cr()) * SAPLING_CELL, z = (gz + 0.1 + 0.8 * cr()) * SAPLING_CELL;
    if (!inside(x, z)) return;
    const f = field.forestAt(x, z);
    const vi = BIG + Math.floor(cr() * 3), s = 1 + 1.5 * cr();
    const crownGap = Math.hypot(x, z) - firs[vi].reach * s - CLEARING;
    if (cr() >= 0.7 * smooth01((f - 0.25) / 0.4) * smooth01(crownGap / 6) * (1 - trail(x, z)) || !slopeOk(x, z)) return;
    if (trunks.some((o) => Math.hypot(o.x - x, o.z - z) < o.r + firs[vi].trunk * s + 0.6) || reservedHit(x, z, firs[vi].reach * s * 0.6)) return;
    putTree(vi, -1, x, z, s, cr);
  });

  // --- props: rocks, stumps, logs, ferns. Chunk-seeded rejection sampling; solid footprints stay inside the chunk
  // (ponytail: so neighbours never need each other's props; a boulder can't straddle a chunk border)
  const r = rng(seedOf(seed, cx, cz, 31));
  const props: number[] = [];
  const blockers: Circle[] = [...trunks, ...reserved];
  const free = (x: number, z: number, pr: number, gap = 0.5) => Math.hypot(x, z) > 6 + pr && trail(x, z) < 0.3
    && !blockers.some((c) => Math.hypot(c.x - x, c.z - z) < c.r + pr + gap);
  const spot = (pr: number, want: (x: number, z: number) => number): [number, number] | null => {
    for (let i = 0; i < 40; i++) {
      const x = x0 + pr + r() * (CHUNK - 2 * pr), z = z0 + pr + r() * (CHUNK - 2 * pr);
      if (r() < want(x, z) && free(x, z, pr)) return [x, z];
    }
    return null;
  };
  /** lowest ground under a footprint: natural props sit half-buried on slopes instead of hanging over the downhill side */
  const lowest = (x: number, z: number, rad: number) => {
    let y = ground(x, z);
    for (let a = 0; a < 8; a++) y = Math.min(y, ground(x + rad * Math.cos(a * Math.PI / 4), z + rad * Math.sin(a * Math.PI / 4)));
    return y;
  };
  const forest = (lo: number) => (x: number, z: number) => smooth01((field.forestAt(x, z) - lo) / 0.4);
  const count = (perPatch: number) => Math.floor(perPatch * PER_CHUNK + r());
  // mossy rocks: mostly small, 1 in 10 a 1.5-3 m boulder (those collide)
  for (let i = count(80); i > 0; i--) {
    const u = r(), d = r() < 0.1 ? 1.5 + 1.5 * r() : 0.25 + 0.9 * r() ** 2; // footprint diameter (m)
    const at = spot(d / 2, () => 1);
    if (!at) continue;
    const g0 = 0.85 + 0.25 * r();
    props.push(PROP_ROCK, u, at[0], lowest(at[0], at[1], d / 2) - 0.04 * d, at[1], 0, r() * Math.PI * 2, 0, d, 0.8 + 0.4 * r(), g0, g0, g0);
    if (d > 1.2) blockers.push({ x: at[0], z: at[1], r: d / 2 * 0.75 });
  }
  for (let i = count(14); i > 0; i--) { // stumps where the forest is
    const s = 0.8 + 0.5 * r(), pr = 0.75 * s;
    const at = spot(pr, forest(0.4));
    if (!at) continue;
    const g0 = 0.85 + 0.25 * r();
    props.push(PROP_STUMP, 0, at[0], lowest(at[0], at[1], pr) - 0.03, at[1], 0, r() * Math.PI * 2, 0, s, 1, g0, g0, g0);
    blockers.push({ x: at[0], z: at[1], r: 0.6 * s });
  }
  for (let i = count(10); i > 0; i--) { // fallen logs (~3 m along local x): random yaw, pitched to the ground between their ends
    const s = 0.8 + 0.5 * r(), half = 1.5 * s, yaw = r() * Math.PI * 2;
    const at = spot(half, forest(0.3));
    if (!at) continue;
    const [x, z] = at, ux = Math.cos(yaw), uz = -Math.sin(yaw); // local +x after the yaw
    const y0 = ground(x - ux * half, z - uz * half), y1 = ground(x + ux * half, z + uz * half);
    const g0 = 0.85 + 0.25 * r();
    props.push(PROP_LOG, 0, x, Math.min((y0 + y1) / 2, ground(x, z)) - 0.06 * s, z, 0, yaw, Math.atan2(y1 - y0, 2 * half), s, 1, g0, g0, g0);
    for (const k of [-1, 0, 1]) blockers.push({ x: x + ux * k * s, z: z + uz * k * s, r: 0.25 * s });
  }
  // ferns: 40% hug tree bases, the rest favour the forest floor
  const own = trunks.filter((t) => inside(t.x, t.z));
  const floor = forest(0.3);
  for (let i = 0, n = count(2500); i < n; i++) {
    let at: [number, number] | null = null;
    if (i % 5 < 2) {
      for (let k = 0; k < 20 && !at && own.length; k++) {
        const t = own[Math.floor(r() * own.length)], a = r() * Math.PI * 2, d = t.r + 0.6 + 2.5 * r() ** 2;
        const x = t.x + d * Math.cos(a), z = t.z + d * Math.sin(a);
        if (inside(x, z) && free(x, z, 0)) at = [x, z];
      }
    } else at = spot(0, (x, z) => 0.15 + 0.85 * floor(x, z));
    if (!at) continue;
    const s = 0.7 + 0.7 * r(), rx = (r() - 0.5) * 0.2, ry = r() * Math.PI * 2, rz = (r() - 0.5) * 0.2;
    const v = 0.8 + 0.3 * r(), w = r();
    props.push(PROP_FERN, r(), at[0], ground(at[0], at[1]) - 0.03 * s, at[1], rx, ry, rz, s, 1, v * (0.92 + 0.14 * w), v, v * (0.95 - 0.1 * w));
  }

  // --- flora kits picked for this seed, patches scattered by forest density
  const fr = rng(seedOf(seed, cx, cz, 53));
  const flora: number[] = [];
  const want: Record<Where, (x: number, z: number) => number> = {
    clearing: (x, z) => 1 - smooth01((field.forestAt(x, z) - 0.2) / 0.3),
    edge: (x, z) => Math.max(0, 1 - 3 * Math.abs(field.forestAt(x, z) - 0.45)),
    forest: (x, z) => smooth01((field.forestAt(x, z) - 0.35) / 0.4),
    trunks: () => 1,
  };
  const ffree = (x: number, z: number, pr: number) => Math.hypot(x, z) > 7 && free(x, z, pr, 0.3);
  for (const ki of init.flora) {
    const f = FLORA[ki];
    for (let n = 0, total = Math.floor(f.count * PER_CHUNK + fr()); n < total;) {
      let at: [number, number] | null = null;
      for (let k = 0; k < 30 && !at; k++) {
        let x: number, z: number;
        if (f.where === 'trunks' && own.length) {
          const t = own[Math.floor(fr() * own.length)], a = fr() * Math.PI * 2, dd = t.r + 0.4 + 1.6 * fr();
          x = t.x + Math.cos(a) * dd; z = t.z + Math.sin(a) * dd;
          if (Math.hypot(x, z) < 7 || trail(x, z) > 0.3) continue;
        } else {
          x = x0 + fr() * CHUNK; z = z0 + fr() * CHUNK;
          if (fr() > want[f.where](x, z) || !ffree(x, z, f.solid ? 1 : 0.2)) continue;
        }
        at = [x, z];
      }
      if (!at) { n++; continue; }
      for (let k = 0; k < f.patch && n < total; k++, n++) {
        const u = fr(), a = fr() * Math.PI * 2, dd = k ? 0.3 + 1.2 * fr() : 0;
        const x = at[0] + Math.cos(a) * dd, z = at[1] + Math.sin(a) * dd;
        const s = f.scale[0] + (f.scale[1] - f.scale[0]) * fr();
        flora.push(ki, u, x, ground(x, z) - 0.03 * s, z, fr() * Math.PI * 2, s, (fr() - 0.5) * 0.12, (fr() - 0.5) * 0.12);
        if (f.solid) blockers.push({ x, z, r: 0.8 });
      }
    }
  }

  // --- grass clumps on a world grid, thinned under dense forest, on trails and on landmark / camp footprints
  const grassM: number[] = [], grassR: number[] = [];
  /** cells lo..hi of a grid with origin ox (both axes); the regular pass is the unbounded world grid */
  const grassPass = (cell: number, ox: number, lo: number, hi: number, hs: number, near: boolean) => {
    const i0 = Math.max(lo, Math.floor((x0 - ox) / cell) - 1), i1 = Math.min(hi, Math.floor((x0 + CHUNK - ox) / cell) + 1);
    const j0 = Math.max(lo, Math.floor((z0 - ox) / cell) - 1), j1 = Math.min(hi, Math.floor((z0 + CHUNK - ox) / cell) + 1);
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      const x = ox + (i + hash2(i, j, hs + 11)) * cell, z = ox + (j + hash2(i, j, hs + 12)) * cell;
      if (!inside(x, z) || (Math.hypot(x, z) < NEAR_R) !== near) continue;
      const f = field.forestAt(x, z);
      let keep = (1 - 0.8 * smooth01((f - 0.35) / 0.5)) * (1 - 0.9 * trail(x, z));
      for (const c of reserved) keep *= 0.15 + 0.85 * smooth01((Math.hypot(c.x - x, c.z - z) - c.r * 0.6) / (c.r * 0.4));
      if (hash2(i, j, hs + 13) > keep) continue;
      const y = ground(x, z) - 0.03, s = (0.35 + 0.35 * hash2(i, j, hs + 14)) * (1.2 - 0.45 * f);
      const yaw = hash2(i, j, hs + 15) * Math.PI * 2, w = s * (0.8 + 0.5 * hash2(i, j, hs + 16));
      const c = Math.cos(yaw), sn = Math.sin(yaw);
      grassM.push(c * w, 0, -sn * w, 0, 0, s, 0, 0, sn * w, 0, c * w, 0, x, y, z, 1);
      grassR.push(x, y, z, s);
    }
  };
  grassPass(GRASS_CELL, 0, -Infinity, Infinity, seed, false);
  if (Math.abs(x0 + CHUNK / 2) < NEAR_R + CHUNK && Math.abs(z0 + CHUNK / 2) < NEAR_R + CHUNK) {
    grassPass(NEAR_CELL, -NEAR_R, 0, Math.floor((2 * NEAR_R) / NEAR_CELL) - 1, seed + 1000, true);
  }

  // --- blue flowers: the hero patch in front of spawn + flowersAt patches (clusters of 1-3)
  const fl = rng(seedOf(seed, cx, cz, 61));
  const spots: [number, number][] = [];
  if (x0 < 13.5 && x0 + CHUNK > -3.5 && z0 < 13.5 && z0 + CHUNK > -3.5) {
    for (let i = 0; i < 46; i++) for (let j = 0; j < 46; j++) {
      const px = -3 + i * 0.35 + (hash2(i, j, seed + 110) - 0.5) * 0.35, pz = -3 + j * 0.35 + (hash2(i, j, seed + 111) - 0.5) * 0.35;
      if (!inside(px, pz)) continue;
      const d = Math.hypot(px, pz), ang = Math.atan2(pz, px);
      const ring = smooth01(d - 3) * (1 - smooth01((d - 10) / 2));
      const wedge = smooth01((ang + 0.45) / 0.35) * (1 - smooth01((ang - 1.65) / 0.35));
      const blob = hash2(Math.floor(px / 2), Math.floor(pz / 2), seed + 102);
      if (hash2(i, j, seed + 112) < ring * wedge * (0.06 + 0.3 * blob)) spots.push([px, pz]); // sparse: dense patches stack into one glowing stripe
    }
  }
  cells(1.6, 0, (i, j) => {
    const x = (i + hash2(i, j, seed + 103)) * 1.6, z = (j + hash2(i, j, seed + 104)) * 1.6;
    if (!inside(x, z)) return;
    const p = field.flowersAt(x, z);
    if (hash2(i, j, seed + 105) > p * p * 0.5) return;
    for (let k = 1 + Math.floor(hash2(i, j, seed + 106) * 3); k > 0; k--) spots.push([x + (fl() - 0.5) * 0.7, z + (fl() - 0.5) * 0.7]);
  });
  const flowerM: number[] = [], flowerP: number[] = [];
  for (const [x, z] of spots) {
    const s = 1.15 + fl() * 0.55; // heads at 0.55-0.85 m: clear the grass tips or they read as blue speckle haze
    compose(flowerM, x, ground(x, z) - 0.02, z, (fl() - 0.5) * 0.25, fl() * Math.PI * 2, (fl() - 0.5) * 0.25, s, s, s);
    flowerP.push(fl());
  }

  // --- fireflies: the hero swarm over the spawn flowers (one seeded list, each chunk keeps its share) + 30 per chunk
  const fireB: number[] = [], fireR: number[] = [];
  const mote = (x: number, z: number, q: () => number) => {
    fireB.push(x, ground(x, z) + 0.7 + Math.pow(q(), 1.6) * 2, z, 0.05 + q() * 0.06);
    fireR.push(q(), q(), q(), q());
  };
  const hr = rng(seed + 201);
  for (let i = 0; i < 135; i++) {
    const a = -0.3 + hr() * 2.1, d = 3 + hr() * 9, x = Math.cos(a) * d, z = Math.sin(a) * d;
    if (inside(x, z)) mote(x, z, hr); else for (let k = 0; k < 6; k++) hr(); // same draw count either way
  }
  for (let i = 0; i < 30; i++) {
    let x = x0, z = z0;
    const wantFlowers = fl() < 0.55; // 55% over flower patches, the rest drifting anywhere in the forest air
    for (let t = 0; t < 40; t++) {
      x = x0 + fl() * CHUNK; z = z0 + fl() * CHUNK;
      if (!wantFlowers || field.flowersAt(x, z) > 0.3) break;
    }
    mote(x, z, fl);
  }

  return {
    gen: init.gen, cx, cz, pos, nrm, splat, tone, hf,
    trees: new Float64Array(trees), props: new Float64Array(props), flora: new Float64Array(flora),
    grassM: new Float32Array(grassM), grassR: new Float32Array(grassR), flowerM: new Float32Array(flowerM), flowerP: new Float32Array(flowerP),
    fireB: new Float32Array(fireB), fireR: new Float32Array(fireR),
  };
}

/** terrain tone noise (moss -> olive patches, brightness mottling), one per seed */
let _patch: { seed: number; n: (x: number, z: number) => number } | null = null;
function patchNoise(seed: number) {
  if (_patch?.seed !== seed) _patch = { seed, n: createNoise2D(rng(seed + 202)) };
  return _patch.n;
}

export const transferables = (d: ChunkData) => [d.pos, d.nrm, d.splat, d.tone, d.hf, d.trees, d.props, d.flora, d.grassM, d.grassR, d.flowerM, d.flowerP, d.fireB, d.fireR].map((a) => a.buffer);

/** split a chunk's trees into those to instance and those felled earlier this session (they come back as stumps) */
export function felledSplit(trees: Float64Array, felled: ReadonlySet<number>) {
  const alive: number[] = [], stumps: number[] = [];
  for (let k = 0; k < trees.length / TREE; k++) {
    const id = trees[k * TREE + 1];
    (id >= 0 && felled.has(id) ? stumps : alive).push(k);
  }
  return { alive, stumps };
}

/**
 * Asserts on the M6 contract (throws on failure): (a) heights match bit-exactly across chunk borders, (b) pads are flat
 * within 5 cm over their footprint and stay inside their region, (c) same seed + chunk -> identical arrays, (d) a felled
 * tree comes back as a stump after its chunk unloads and reloads. Returns timings for the log.
 */
export function worldSelfCheck(seeds = [1, 2, 7, 42]) {
  const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(`worldSelfCheck: ${msg}`); };
  const firs: FirInfo[] = [...Array(6)].map(() => ({ reach: 3, trunk: 0.3, height: 9 })).concat([...Array(3)].map(() => ({ reach: 1, trunk: 0.1, height: 1.5 })));
  const out = { ms: 0, chunks: 0, trees: 0, grass: 0, flowers: 0, props: 0, flora: 0 };
  for (const seed of seeds) {
    const init: ChunkInit = { seed, gen: 0, firs, flora: floraPicks(seed) };
    const g = createGround(seed);
    const t0 = performance.now();
    const c00 = buildChunk(g, 0, 0, init), c10 = buildChunk(g, 1, 0, init), c01 = buildChunk(g, 0, 1, init);
    const cm = buildChunk(g, -1, -1, init), cm0 = buildChunk(g, -1, 0, init);
    out.ms += performance.now() - t0; out.chunks += 5;
    for (const c of [c00, c10, c01, cm, cm0]) {
      out.trees += c.trees.length / TREE; out.grass += c.grassR.length / 4; out.flowers += c.flowerM.length / 16;
      out.props += c.props.length / PROP; out.flora += c.flora.length / FLORA_REC;
      assert(c.grassM.length / 16 === c.grassR.length / 4 && c.fireB.length === c.fireR.length, 'instance arrays out of step');
    }
    // (a) shared border rows/columns: exact, render and physics
    for (let k = 0; k < N; k++) {
      assert(c00.hf[k * N + N - 1] === c10.hf[k * N], `seed ${seed}: x border row ${k}`);
      assert(c00.hf[(N - 1) * N + k] === c01.hf[k], `seed ${seed}: z border col ${k}`);
      assert(c00.pos[(k * N + N - 1) * 3 + 1] === c10.pos[k * N * 3 + 1], `seed ${seed}: mesh border ${k}`);
      assert(Math.abs(c00.nrm[(k * N + N - 1) * 3 + 1] - c10.nrm[k * N * 3 + 1]) < 1e-4, `seed ${seed}: normal seam ${k}`);
      assert(cm.hf[(N - 1) * N + k] === cm0.hf[k] && cm0.hf[k * N + N - 1] === c00.hf[k * N], `seed ${seed}: negative chunk border ${k}`);
    }
    // (b) every pad of the 3x3 regions around spawn: flat over the footprint (incl. chunk mesh vertices), inside its region
    for (let rx = -1; rx <= 1; rx++) for (let rz = -1; rz <= 1; rz++) {
      const p = g.plan(rx, rz);
      for (const pad of p.pads) {
        assert(Math.max(Math.abs(pad.x - p.cx), Math.abs(pad.z - p.cz)) + pad.r + pad.blend <= REGION / 2, `seed ${seed}: pad leaves region ${rx},${rz}`);
        for (let k = 0; k < 64; k++) {
          const a = k * 2.4, d = (pad.r - 2) * Math.sqrt(k / 63); // the footprint (pad minus margin)
          const h = g.height(pad.x + Math.cos(a) * d, pad.z + Math.sin(a) * d);
          assert(Math.abs(h - pad.level) <= 0.05, `seed ${seed}: pad at ${pad.x.toFixed(1)},${pad.z.toFixed(1)} not flat (${(h - pad.level).toFixed(3)})`);
        }
        const cc = buildChunk(g, Math.floor(pad.x / CHUNK), Math.floor(pad.z / CHUNK), init);
        for (let v = 0; v < N * N; v++) {
          const x = cc.cx * CHUNK + cc.pos[v * 3], z = cc.cz * CHUNK + cc.pos[v * 3 + 2];
          if (Math.hypot(x - pad.x, z - pad.z) < pad.r - 1.5) assert(Math.abs(cc.pos[v * 3 + 1] - pad.level) <= 0.05, `seed ${seed}: pad mesh vertex off`);
        }
      }
      if (rx === 0 && rz === 0) {
        if (p.landmark) { const d = Math.hypot(...p.landmarkAt); assert(d >= 26 - 1e-9 && d <= 52 + 1e-9, `seed ${seed}: spawn landmark at ${d.toFixed(1)} m`); }
        if (p.camp) { const d = Math.hypot(...p.camp); assert(d >= 15 - 1e-9 && d <= 34 + 1e-9, `seed ${seed}: spawn camp at ${d.toFixed(1)} m`); }
        assert(!!p.dummy && Math.abs(Math.hypot(...p.dummy) - 6) < 1e-9, 'dummy 6 m from spawn');
      }
    }
    // (c) determinism: a fresh ground (cold plan caches) gives identical arrays
    const again = buildChunk(createGround(seed), 1, 0, init);
    for (const k of ['pos', 'nrm', 'splat', 'tone', 'hf', 'trees', 'props', 'flora', 'grassM', 'grassR', 'flowerM', 'flowerP', 'fireB', 'fireR'] as const) {
      const a = c10[k], b = again[k];
      assert(a.length === b.length && a.every((v, i) => v === b[i]), `seed ${seed}: ${k} differs between builds`);
    }
    // (d) fell the chunk's first big fir, "unload", rebuild from scratch: it comes back as a stump, everything else stands
    const felled = new Set<number>();
    const k0 = [...Array(c10.trees.length / TREE).keys()].find((k) => c10.trees[k * TREE + 1] >= 0);
    if (k0 !== undefined) {
      felled.add(c10.trees[k0 * TREE + 1]);
      const back = felledSplit(buildChunk(createGround(seed), 1, 0, init).trees, felled);
      assert(back.stumps.length === 1 && back.stumps[0] === k0 && back.alive.length === c10.trees.length / TREE - 1, `seed ${seed}: felled tree not remembered`);
    }
  }
  return out;
}
