import * as THREE from 'three/webgpu';
import { texture, normalWorld } from 'three/tsl';
import { createNoise4D } from 'simplex-noise';
import { rng } from '../world/height';
import type { N } from './types';

/**
 * One baked, tileable 256² noise texture replaces every per-pixel procedural noise
 * (mx_fractal_noise / mx_worley / mx_noise cost ~15 ms a frame on the Intel iGPU).
 * rgb = three independent 3-octave fbm fields, a = worley F1 (8x8 cells). All 0..1, centred ~0.5.
 * Octave 1 has ~7.5 features per tile.
 */
const SIZE = 256;

function bake(): THREE.DataTexture {
  const n4 = createNoise4D(rng(7));
  const TAU = Math.PI * 2;
  const data = new Uint8Array(SIZE * SIZE * 4);

  const C = 8; // worley cells per tile
  const r = rng(11);
  const pts = Array.from({ length: C * C }, () => [r(), r()]);

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const u = x / SIZE, v = y / SIZE;
      // torus mapping: 4D noise on two circles is seamless in u and v
      const cu = Math.cos(TAU * u), su = Math.sin(TAU * u), cv = Math.cos(TAU * v), sv = Math.sin(TAU * v);
      const fbm = (o: number) => {
        let s = 0, a = 0.5;
        for (let k = 0, R = 1.2; k < 3; k++, R *= 2, a *= 0.5) s += a * n4(cu * R + o, su * R, cv * R, sv * R + o);
        return s / 0.875; // ~ -1..1
      };
      // worley F1 with wrap-around neighbours
      const gx = u * C, gy = v * C, ix = Math.floor(gx), iy = Math.floor(gy);
      let f1 = 9;
      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          const cx = ix + i, cy = iy + j;
          const p = pts[((cy % C + C) % C) * C + ((cx % C + C) % C)];
          f1 = Math.min(f1, Math.hypot(cx + p[0] - gx, cy + p[1] - gy));
        }
      }
      const o = (y * SIZE + x) * 4;
      data[o] = 255 * (fbm(0) * 0.5 + 0.5);
      data[o + 1] = 255 * (fbm(31.7) * 0.5 + 0.5);
      data[o + 2] = 255 * (fbm(-57.3) * 0.5 + 0.5);
      data[o + 3] = 255 * Math.min(f1, 1);
    }
  }

  const t = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

export const noiseTexture = bake();

/** Fragment-stage sample (mipmapped). uv in tiles. */
export function noise(uv: N): N {
  return texture(noiseTexture, uv);
}

/** Vertex-stage sample (explicit LOD 0, no derivatives in the vertex shader). */
export function noiseVertex(uv: N): N {
  return (texture(noiseTexture, uv) as N).level(0);
}

/** World-space triplanar sample: 3 fetches, no stretching on trunks, rocks or armour. */
export function triplanar(p: N): N {
  const w: N = normalWorld.abs();
  const ws: N = w.div(w.x.add(w.y).add(w.z));
  return noise(p.yz).mul(ws.x).add(noise(p.xz).mul(ws.y)).add(noise(p.xy).mul(ws.z));
}
