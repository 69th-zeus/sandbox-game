import { Fn, uv, vec2, vec3, vec4, float, max, mix, pow, sqrt, select, smoothstep, rtt, textureSize } from 'three/tsl';
import { gaussianBlur } from 'three/addons/tsl/display/GaussianBlurNode.js';
import type { N } from './types';

export interface KuwaharaOptions {
  mode: 'generalized' | 'anisotropic';
  /** Render-target scale for the filter, e.g. 0.5 = half resolution. */
  resolutionScale: number;
  /** Base radius in pixels of the scaled target. */
  radius: N;
  /** Radius where mask.g == 1 (hero/enemies stay readable). */
  crispRadius: N;
  /** Camera angular speed in rad/s (set every frame by main). */
  camSpeed: N;
  /** 0..1: how much the radius shrinks when the camera whips around. */
  camSpeedFalloff: N;
  /** Sector weight sharpness q (Blender "Sharpness"), ~8-16. */
  sharpness: N;
  /**
   * Eccentricity: higher = longer strokes along edges. Mapped to the paper's alpha = 4 / value,
   * so 4 = paper alpha 1 (Blender eccentricity 1 / Acerola default); 0.5 ~ round, 12 = max stretch.
   */
  alpha: N;
  /** MRT mask texture node, .g = crisp. */
  mask: N;
}

// Polynomial sector weights: Kyprianidis, Semmo, Kang, Döllner 2010, as used in Acerola's MIT
// AnisotropicKuwahara.shader (zero crossing 0.58, zeta ~ 2 tap spacings, gaussian exp(-3.125|v|^2)).
const ZERO_CROSSING = 0.58;
/** Std-dev floor (compressed units): flatter sectors all count as equally flat, so flat areas average smoothly. */
const SIGMA_FLOOR = 0.02;
/** Taps across the kernel disk: 6 -> 32 taps (iGPU tier), 8 -> 52 taps. */
const GRID = { generalized: 6, anisotropic: 8 } as const;

export interface Tap { x: number; y: number; w: number[] }

/**
 * Fixed GxG tap grid on the kernel disk |v| <= 0.5, with the 8 sector weights baked per tap
 * (the grid is fixed in kernel space, so the weights are compile-time constants) and
 * normalised so each sector's weights sum to 1.
 */
export function sectorTaps(G: number): Tap[] {
  const zeta = 2 / G;
  const s = Math.sin(ZERO_CROSSING);
  const eta = (zeta + Math.cos(ZERO_CROSSING)) / (s * s);
  const taps: Tap[] = [];
  const total = new Array<number>(8).fill(0);
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G; i++) {
      const x = (i + 0.5) / G - 0.5, y = (j + 0.5) / G - 0.5;
      if (x * x + y * y > 0.25) continue;
      const w = new Array<number>(8);
      const four = (vx: number, vy: number, k: number) => {
        const vxx = zeta - eta * vx * vx, vyy = zeta - eta * vy * vy;
        w[k] = Math.max(0, vy + vxx) ** 2;
        w[k + 2] = Math.max(0, -vx + vyy) ** 2;
        w[k + 4] = Math.max(0, -vy + vxx) ** 2;
        w[k + 6] = Math.max(0, vx + vyy) ** 2;
      };
      four(x, y, 0);
      four(Math.SQRT1_2 * (x - y), Math.SQRT1_2 * (x + y), 1);
      const g = Math.exp(-3.125 * (x * x + y * y)) / w.reduce((a, b) => a + b, 0);
      for (let k = 0; k < 8; k++) total[k] += (w[k] *= g);
      taps.push({ x, y, w });
    }
  }
  for (const t of taps) for (let k = 0; k < 8; k++) t.w[k] /= total[k];
  return taps;
}

/**
 * 8-sector Kuwahara at o.resolutionScale. 'generalized': circular kernel, 32 taps.
 * 'anisotropic': structure tensor -> gaussian blur -> elliptical kernel along edges, 52 taps.
 * Returns a non-texture node (bilinear upsample + expand) so the next pass samples it at full res.
 */
export function kuwahara(input: N, o: KuwaharaOptions): N {
  const opts = { resolutionScale: o.resolutionScale, depthBuffer: false };
  const pixel = (tex: N) => vec2(1).div(vec2(textureSize(tex) as N));

  // Stats run in c/(1+c) so bright bloom doesn't own the variance. At 0.5 scale the bilinear fetch
  // of the full-res scene is a free 2x2 box downsample. Clamp: an overflowed half-float (+Inf) pixel
  // would give Inf/Inf = NaN and blot out a whole kernel disk.
  const hdr = input.rgb.clamp(0, 65504);
  const src: N = Object.assign(rtt(vec4(hdr.div(hdr.add(1)), 1), null, null, opts), { name: 'kuwaharaSource' });

  let tensor: N = null;
  if (o.mode === 'anisotropic') {
    // Sobel structure tensor (E, G, F) = (gx.gx, gy.gy, gx.gy), summed over rgb. Gradients are scaled
    // x16 (tensor x256, max 768) so faint foggy gradients stay out of half-float subnormals; the
    // eigen maths below is scale-invariant.
    const sobel = Fn(() => {
      const p = uv();
      const d = pixel(src).toVar();
      const at = (x: number, y: number) => src.sample(p.add(d.mul(vec2(x, y)))).rgb.toVar();
      const l0 = at(-1, -1), l1 = at(-1, 0), l2 = at(-1, 1);
      const m0 = at(0, -1), m2 = at(0, 1);
      const r0 = at(1, -1), r1 = at(1, 0), r2 = at(1, 1);
      const gx = l0.add(l1.mul(2)).add(l2).sub(r0).sub(r1.mul(2)).sub(r2).mul(4).toVar();
      const gy = l0.add(m0.mul(2)).add(r0).sub(l2).sub(m2.mul(2)).sub(r2).mul(4).toVar();
      return vec4(gx.dot(gx), gy.dot(gy), gx.dot(gy), 1);
    });
    tensor = gaussianBlur(Object.assign(rtt(sobel(), null, null, opts), { name: 'structureTensor' }), null, 2);
  }

  const taps = sectorTaps(GRID[o.mode]);

  const filter = Fn(() => {
    const p = uv().toVar();
    const px = pixel(src).toVar();
    const slow = float(1).sub(o.camSpeedFalloff.mul(smoothstep(0.5, 4.0, o.camSpeed)));
    const r = max(mix(o.radius, o.crispRadius, o.mask.sample(p).g).mul(slow), 1).toVar();

    // Kernel axes in uv: tap uv = p + ex * v.x + ey * v.y, v on the |v| <= 0.5 disk.
    let ex: N, ey: N;
    if (tensor) {
      const g = tensor.xyz.toVar(); // (E, G, F)
      const gmE = g.y.sub(g.x).toVar();
      const d = sqrt(gmE.mul(gmE).add(g.z.mul(g.z).mul(4))).toVar(); // not pow(): negative base is undefined
      const v = vec2(gmE.add(d).mul(0.5), g.z.negate()).toVar(); // (lambda1 - E, -F): edge tangent
      const len = v.length().toVar();
      const t = select(len.greaterThan(1e-10), v.div(len), vec2(0, 1)).toVar();
      const A = d.div(max(g.x.add(g.y), 1e-10)).toVar(); // (l1 - l2) / (l1 + l2)
      const al = float(4).div(max(o.alpha, 0.01)).toVar(); // eccentricity -> paper alpha
      const a = r.mul(al.add(A).div(al).clamp(0.1, 2)).mul(2);
      const b = r.mul(al.div(al.add(A)).clamp(0.1, 2)).mul(2);
      ex = t.mul(a).mul(px).toVar();
      ey = vec2(t.y.negate(), t.x).mul(b).mul(px).toVar();
    } else {
      ex = vec2(r.mul(2).mul(px.x), 0).toVar();
      ey = vec2(0, r.mul(2).mul(px.y)).toVar();
    }

    const m = Array.from({ length: 8 }, () => vec3(0).toVar());
    const s = Array.from({ length: 8 }, () => vec3(0).toVar());
    for (const tap of taps) {
      const c = src.sample(p.add(ex.mul(tap.x)).add(ey.mul(tap.y))).rgb.toVar();
      const cc = c.mul(c).toVar();
      tap.w.forEach((w, k) => {
        if (w === 0) return;
        m[k].addAssign(c.mul(w));
        s[k].addAssign(cc.mul(w));
      });
    }

    const sum = vec3(0).toVar();
    const wsum = float(0).toVar();
    for (let k = 0; k < 8; k++) {
      const v = s[k].sub(m[k].mul(m[k])).abs();
      const sigma = max(sqrt(v.x.add(v.y).add(v.z)), SIGMA_FLOOR);
      const w = pow(float(SIGMA_FLOOR).div(sigma), o.sharpness).toVar(); // in (0, 1], no overflow
      sum.addAssign(m[k].mul(w));
      wsum.addAssign(w);
    }
    return vec4(sum.div(wsum), 1);
  });

  const kuw: N = Object.assign(rtt(filter(), null, null, opts), { name: 'kuwaharaFilter' });
  const x = kuw.rgb.min(0.999);
  return vec4(x.div(float(1).sub(x)), 1);
}
