import { createNoise2D } from 'simplex-noise';

/** Deterministic PRNG (mulberry32). Same seed -> same world. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable hash of two ints + seed -> [0,1). Used for jittered-grid scatter that is seamless across chunks. */
export function hash2(x: number, z: number, seed: number) {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(z | 0, 668265263) + Math.imul(seed | 0, 2147483647)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export interface Field {
  seed: number;
  /** Terrain height in metres at world (x, z). */
  heightAt(x: number, z: number): number;
  /** 0..1, how forested this spot is (low = clearing). */
  forestAt(x: number, z: number): number;
  /** 0..1, blue-flower patch mask. */
  flowersAt(x: number, z: number): number;
}

export function createField(seed: number): Field {
  const r = rng(seed);
  const nH = createNoise2D(r);
  const nW = createNoise2D(r);
  const nF = createNoise2D(r);
  const nB = createNoise2D(r);

  const fbm = (n: (x: number, y: number) => number, x: number, z: number, oct: number) => {
    let a = 0.5, f = 1, s = 0;
    for (let i = 0; i < oct; i++) { s += a * n(x * f, z * f); f *= 2; a *= 0.5; }
    return s;
  };

  return {
    seed,
    heightAt(x, z) {
      // domain warp keeps the hills from looking like noise
      const wx = x + 12 * nW(x * 0.008, z * 0.008);
      const wz = z + 12 * nW(z * 0.008 + 31.7, x * 0.008);
      return 6 * fbm(nH, wx * 0.012, wz * 0.012, 5) + 1.2 * nH(x * 0.06, z * 0.06);
    },
    forestAt(x, z) {
      return Math.min(1, Math.max(0, 0.55 + 0.6 * fbm(nF, x * 0.015, z * 0.015, 3)));
    },
    flowersAt(x, z) {
      const v = fbm(nB, x * 0.03, z * 0.03, 3);
      return Math.min(1, Math.max(0, (v - 0.05) * 3));
    },
  };
}
