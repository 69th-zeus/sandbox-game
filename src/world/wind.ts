import { uniform, vec2, vec3, float, time, sin, smoothstep, positionWorld, mx_noise_float } from 'three/tsl';
import type { N } from '../painterly/types';

/** Shared wind: grass, flowers and leaves all sample this so gusts travel across the field together. */
export const wind = {
  strength: uniform(1.3),
  /** world XZ direction, normalised in use */
  dir: uniform(vec2(1, 0.35)),
  speed: uniform(1),
};

/** Returns a world-space XZ sway vector (roughly -1.3..1.3 times strength) for a world XZ position. */
export function windSway(worldXZ: N): N {
  const t = time.mul(wind.speed);
  const d = wind.dir.normalize();
  const gust = mx_noise_float(vec3(worldXZ.mul(0.04).sub(d.mul(t.mul(0.6))), t.mul(0.15))).mul(0.5).add(0.5);
  const flutter = sin(t.mul(3.1).add(worldXZ.x.mul(0.7)).add(worldXZ.y.mul(0.43))).mul(0.25);
  return d.mul(gust.add(flutter)).mul(wind.strength);
}

/**
 * Overcast-day life: soft cloud shadows drifting with the wind (multiply into albedo).
 * ponytail: albedo trick, not real light occlusion; fine under a flat overcast sky.
 */
export const clouds = { strength: uniform(0.22), scale: uniform(0.012), speed: uniform(1.6) };
export function cloudShade(): N {
  const t = time.mul(clouds.speed);
  const xz = positionWorld.xz.mul(clouds.scale).sub(wind.dir.normalize().mul(t.mul(0.02)));
  const n = mx_noise_float(vec3(xz, t.mul(0.01))).mul(0.5).add(0.5);
  return float(1).sub(smoothstep(0.45, 0.75, n).mul(clouds.strength));
}

/** 0.6..1.4 wobble for ground fog so it rolls through the trees instead of sitting flat. */
export function fogDrift(): N {
  const t = time.mul(wind.speed);
  const xz = positionWorld.xz.mul(0.035).sub(wind.dir.normalize().mul(t.mul(0.25)));
  return mx_noise_float(vec3(xz, t.mul(0.04))).mul(0.4).add(1);
}
