import { createNoise2D } from 'simplex-noise';
import { createField, rng, hash2, type Field } from './height';

/**
 * The one ground-height function (M6): base fbm (height.ts) plus flat pads under landmarks and camps.
 * Pure (no three.js): the chunk worker imports the same module, so render, physics, scatter, blocks, wildlife and
 * enemies all agree to the bit on any (x, z) of the infinite world.
 */

export const CHUNK = 32; // m, streaming chunk
export const REGION = 160; // m, one landmark / camp / herd plan per region; region (0, 0) is centred on spawn

export type Landmark = 'chapel' | 'law_ruin' | 'graveyard';
export const LANDMARK_R: Record<Landmark, number> = { chapel: 15, law_ruin: 10, graveyard: 7 }; // chapel 26 x 18 m, law ruin 13.5 m square
export const CAMP_R = 6.5;
/** spawn clearing: canopy-free radius around the knight's start (the default camera sits ~7 m out) */
export const CLEARING = 9;
const PAD_MARGIN = 2, BLEND = 10, CAMP_BLEND = 8; // m: pad radius past the footprint, smoothstep ramp back to the hills

export const smooth01 = (t: number) => {
  t = Math.min(1, Math.max(0, t));
  return t * t * (3 - 2 * t);
};

/** a flattened disc: level inside r, smoothstep back to the natural ground over `blend` */
export interface Pad { x: number; z: number; r: number; blend: number; level: number }
export interface Circle { x: number; z: number; r: number }

export interface RegionPlan {
  rx: number; rz: number;
  /** region centre (world m) */
  cx: number; cz: number;
  seed: number;
  landmark: Landmark | null;
  landmarkAt: [number, number];
  camp: [number, number] | null;
  /** training dummy, spawn region only */
  dummy: [number, number] | null;
  /** clearing centres for deer herds */
  herds: [number, number][];
  /** footprints kept free of trees and props */
  reserved: Circle[];
  pads: Pad[];
}

export interface Ground {
  seed: number;
  field: Field;
  /** final ground height (m): fbm + pads */
  height(x: number, z: number): number;
  /** 0..1 winding dirt trails (~3 m wide); trees avoid them */
  trail(x: number, z: number): number;
  plan(rx: number, rz: number): RegionPlan;
}

export const regionOf = (v: number) => Math.floor((v + REGION / 2) / REGION);
/** int key for (i, j) pairs in +-32k */
export const key2 = (i: number, j: number) => (i + 32768) * 65536 + (j + 32768);
const seedOf = (seed: number, i: number, j: number, salt: number) => Math.floor(hash2(i, j, seed + salt) * 4294967296);

export function createGround(seed: number): Ground {
  const field = createField(seed);
  const tn = createNoise2D(rng(seed + 101));
  const trail = (x: number, z: number) => 1 - smooth01(Math.abs(tn(x * 0.012, z * 0.012)) / 0.03);
  const plans = new Map<number, RegionPlan>();
  const g: Ground = {
    seed, field, trail,
    plan(rx, rz) {
      const k = key2(rx, rz);
      let p = plans.get(k);
      if (!p) plans.set(k, (p = planRegion(field, trail, rx, rz)));
      return p;
    },
    height(x, z) {
      let h = field.heightAt(x, z);
      // pads (and their blend rings) stay inside their own region, so only this region's pads can touch (x, z)
      for (const p of g.plan(regionOf(x), regionOf(z)).pads) {
        const d = Math.hypot(x - p.x, z - p.z);
        if (d < p.r + p.blend) h += (p.level - h) * (1 - smooth01((d - p.r) / p.blend));
      }
      return h;
    },
  };
  return g;
}

/**
 * Where a region's landmark / camp / herds go: open, flat, off-trail ground, scored on the base field (no pads yet).
 * The spawn region keeps the M4 layout (landmark 26-52 m, camp 15-34 m from spawn, dummy 6 m in front).
 */
function planRegion(field: Field, trail: (x: number, z: number) => number, rx: number, rz: number): RegionPlan {
  const spawn = rx === 0 && rz === 0;
  const seed = spawn ? field.seed + 101 : seedOf(field.seed, rx, rz, 4441);
  const r = rng(seed);
  const cx = rx * REGION, cz = rz * REGION, half = REGION / 2;
  const slope = (x: number, z: number) => Math.hypot(field.heightAt(x + 1, z) - field.heightAt(x - 1, z), field.heightAt(x, z + 1) - field.heightAt(x, z - 1)) / 2;
  const open = (x: number, z: number, rad: number, forestW = 1) => {
    let s = 0;
    for (let k = 0; k < 8; k++) {
      const px = x + rad * 0.7 * Math.cos(k * Math.PI / 4), pz = z + rad * 0.7 * Math.sin(k * Math.PI / 4);
      s += 3 * slope(px, pz) + forestW * field.forestAt(px, pz) + trail(px, pz);
    }
    return s;
  };
  /** best of 80 random spots dMin..dMax from the anchor, kept `keep` m inside the region edge (pads never cross it) */
  const best = (dMin: number, dMax: number, keep: number, score: (x: number, z: number) => number): [number, number] => {
    let out: [number, number] = [cx, cz], bs = Infinity;
    for (let i = 0; i < 80; i++) {
      const a = r() * Math.PI * 2, d = dMin + (dMax - dMin) * r();
      const x = cx + Math.sin(a) * d, z = cz + Math.cos(a) * d;
      if (Math.abs(x - cx) > half - keep || Math.abs(z - cz) > half - keep) continue;
      const s = score(x, z);
      if (s < bs) { bs = s; out = [x, z]; }
    }
    return out;
  };

  const kinds: Landmark[] = ['chapel', 'law_ruin', 'graveyard'];
  const landmark = r() < (spawn ? 0.9 : 0.6) ? kinds[Math.floor(r() * kinds.length)] : null;
  const LR = landmark ? LANDMARK_R[landmark] : 0;
  const landmarkAt = best(spawn ? 26 : 0, spawn ? 52 : 56, LR + PAD_MARGIN + BLEND + 1, (x, z) => open(x, z, LR));
  const away = (x: number, z: number, d: number) => (landmark && Math.hypot(x - landmarkAt[0], z - landmarkAt[1]) < LR + d ? 99 : 0);
  // the camp sits at a forest edge (near enough to find from spawn). CAMP_GAP keeps either pad off the other's ramp
  // (landmark ramp LR + 12 vs camp pad 8; camp ramp 16 vs landmark pad LR + 2): both stay flat
  const CAMP_GAP = 21;
  let camp = r() < (spawn ? 0.75 : 0.5)
    ? best(spawn ? 15 : 0, spawn ? 34 : 66, CAMP_R + 1.5 + CAMP_BLEND + 1, (x, z) => open(x, z, 6, 0) + 8 * Math.abs(field.forestAt(x, z) - 0.4) + away(x, z, CAMP_GAP))
    : null;
  if (camp && away(camp[0], camp[1], CAMP_GAP)) camp = null; // every candidate collided: no camp rather than a broken pad
  // dummy in front of the spawn camera (CameraRig yaw pi/4 in main.ts)
  const dummy: [number, number] | null = spawn ? [Math.sin(Math.PI / 4 + 0.25) * 6, Math.cos(Math.PI / 4 + 0.25) * 6] : null;
  const herds: [number, number][] = [];
  for (let k = 0; k < 2; k++) { // off the camp (r 6.5 + spawn spread + wander) and the other herd
    herds.push(best(spawn ? 30 : 0, spawn ? 62 : 66, 12, (x, z) => open(x, z, 8) + away(x, z, 12)
      + (camp && Math.hypot(x - camp[0], z - camp[1]) < 20 ? 99 : 0)
      + (herds.some((h) => Math.hypot(x - h[0], z - h[1]) < 25) ? 99 : 0)));
  }

  /** mean base height over the footprint: the pad sits at the ground's average, not perched on its highest point */
  const level = (x: number, z: number, rad: number) => {
    let s = field.heightAt(x, z), n = 1;
    for (const f of [0.5, 1]) for (let k = 0; k < 8; k++, n++) s += field.heightAt(x + rad * f * Math.cos(k * Math.PI / 4), z + rad * f * Math.sin(k * Math.PI / 4));
    return s / n;
  };
  const reserved: Circle[] = [], pads: Pad[] = [];
  if (dummy) reserved.push({ x: dummy[0], z: dummy[1], r: 1.2 });
  if (landmark) {
    reserved.push({ x: landmarkAt[0], z: landmarkAt[1], r: LR });
    pads.push({ x: landmarkAt[0], z: landmarkAt[1], r: LR + PAD_MARGIN, blend: BLEND, level: level(landmarkAt[0], landmarkAt[1], LR) });
  }
  if (camp) {
    reserved.push({ x: camp[0], z: camp[1], r: CAMP_R });
    pads.push({ x: camp[0], z: camp[1], r: CAMP_R + 1.5, blend: CAMP_BLEND, level: level(camp[0], camp[1], CAMP_R) });
  }
  return { rx, rz, cx, cz, seed, landmark, landmarkAt, camp, dummy, herds, reserved, pads };
}
