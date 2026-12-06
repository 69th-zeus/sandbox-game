import { uniform, vec2, float, time, sin, smoothstep, positionWorld } from 'three/tsl';
import type { N } from '../painterly/types';
import { noise, noiseVertex } from '../painterly/noise';

/** Shared wind: grass, flowers and leaves all sample this so gusts travel across the field together. */
export const wind = {
  strength: uniform(1.3),
  /** world XZ direction, normalised in use */
  dir: uniform(vec2(1, 0.35)),
  speed: uniform(1),
};

// The baked noise tile has ~7.5 features per tile, so uv = metres * f / 7.5 gives f features per metre.
// Two layers scrolling at different speeds stand in for the old 3D (x, z, time) noise.

/** Returns a world-space XZ sway vector (roughly -1.3..1.3 times strength) for a world XZ position. Vertex stage. */
export function windSway(worldXZ: N): N {
  const t = time.mul(wind.speed);
  const d = wind.dir.normalize();
  const uv: N = worldXZ.mul(0.0053);
  const gust = noiseVertex(uv.sub(d.mul(t.mul(0.08)))).r.add(noiseVertex(uv.mul(1.7).sub(d.mul(t.mul(0.05))).add(0.37)).g).mul(0.5);
  const flutter = sin(t.mul(3.1).add(worldXZ.x.mul(0.7)).add(worldXZ.y.mul(0.43))).mul(0.25);
  return d.mul(gust.add(flutter)).mul(wind.strength);
}

/**
 * Overcast-day life: soft cloud shadows drifting with the wind (multiply into albedo).
 * ponytail: albedo trick, not real light occlusion; fine under a flat overcast sky.
 */
export const clouds = { strength: uniform(0.22), scale: uniform(0.0025), speed: uniform(1.6) };
export function cloudShade(): N {
  const t = time.mul(clouds.speed);
  const xz: N = positionWorld.xz.mul(clouds.scale).sub(wind.dir.normalize().mul(t.mul(0.004))); // ~2.5 m/s drift
  const n = noise(xz).r;
  return float(1).sub(smoothstep(0.45, 0.75, n).mul(clouds.strength));
}

/** 0.6..1.4 wobble for ground fog so it rolls through the trees instead of sitting flat. */
export function fogDrift(): N {
  const t = time.mul(wind.speed);
  const xz: N = positionWorld.xz.mul(0.0047).sub(wind.dir.normalize().mul(t.mul(0.014))); // ~3 m/s roll
  return noise(xz).b.sub(0.5).mul(0.8).add(1);
}
