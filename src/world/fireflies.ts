import * as THREE from 'three/webgpu';
import {
  instancedBufferAttribute, vec3, vec4, color, mix, step, sin, cos, time, uv, cameraPosition, cameraViewMatrix, smoothstep, mrt,
  packNormalToRGB, vertexStage, uniform,
} from 'three/tsl';
import { ChunkBuffer } from './lod';
import type { N } from '../painterly/types';

/** Look-dev knobs (TSL uniforms, live-tweakable). */
export const fireflies = {
  intensity: uniform(3),
  speed: uniform(1),
  /** world-space falloff instead of scene fog (fog would add grey under additive blending) */
  fadeDensity: uniform(0.035),
};

const CAPACITY = 1200; // motes in the 5x5 chunks around the knight (scatter.ts: ~30 per chunk + the spawn swarm)

/**
 * Instanced camera-facing sprites (r187: Sprite.count + SpriteNodeMaterial, positionNode = per-instance centre).
 * Motion and twinkle are pure vertex shader: static per-instance base + randoms, animated by `time`.
 */
/** Instanced camera-facing sprites (r187: Sprite.count + SpriteNodeMaterial, positionNode = per-instance centre).
 * Motion and twinkle are pure vertex shader; the world fills base (xyz anchor, size) + randoms per chunk. */
export function buildFireflies(scene: THREE.Object3D) {
  const baseA = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY * 4), 4);
  const rndA = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY * 4), 4);
  const b: N = instancedBufferAttribute(baseA);
  const q: N = instancedBufferAttribute(rndA);
  const t: N = time.mul(fireflies.speed);
  const TAU = 6.2832;
  // slow lissajous drift (~1.5 m) plus a small fast wobble
  const drift = vec3(
    sin(t.mul(q.x.mul(0.3).add(0.15)).add(q.y.mul(TAU))).mul(1.4).add(sin(t.mul(1.7).add(q.z.mul(TAU))).mul(0.15)),
    sin(t.mul(q.y.mul(0.4).add(0.2)).add(q.z.mul(TAU))).mul(0.4),
    cos(t.mul(q.z.mul(0.3).add(0.15)).add(q.x.mul(TAU))).mul(1.4).add(cos(t.mul(1.3).add(q.w.mul(TAU))).mul(0.15)),
  );
  const centre: N = b.xyz.add(drift);
  const tw: N = sin(t.mul(q.w.mul(3).add(1.5)).add(q.x.mul(40))).mul(0.5).add(0.5);
  const dist: N = (cameraPosition as N).distance(centre);
  // brightness per mote, all in the vertex stage: twinkle^3 for sparkle, distance fade, near fade
  const bright: N = vertexStage(tw.pow(3).mul(0.85).add(0.15)
    .mul(dist.mul(fireflies.fadeDensity).negate().exp())
    .mul(smoothstep(0.4, 1.2, dist)));

  const mat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
  mat.positionNode = centre;
  mat.scaleNode = b.w.mul(tw.mul(0.4).add(0.6));
  const tint: N = vertexStage(mix(color(0xfff0c4), color(0xbff6ff), step(0.55, q.z)));
  mat.colorNode = tint.mul(fireflies.intensity);
  const d: N = uv().sub(0.5).length().mul(2); // 0 centre .. 1 edge
  const alpha: N = d.oneMinus().clamp(0, 1).pow(2.5).mul(bright);
  mat.opacityNode = alpha;
  mat.alphaTest = 0.02; // discard the quad corners: only the visible disc touches the MRT targets
  // MRT blend modes come from the scene pass (pipeline.ts), where normal/mask are NoBlending, so these values
  // overwrite inside the disc. normal = world-up in view space ~ the grass/ground behind most motes, so the
  // outline pass's normal Sobel stays under threshold there (a camera-facing normal inked a circle round every
  // mote; motes in front of trunks can still get one). mask = bloom (r) + full crisp (g) so the tiny core gets the
  // small Kuwahara radius instead of being voted away by the full one.
  // w carries alpha, so if the pass ever blends normal/mask with MaterialBlending this becomes a correct additive no-op/glow.
  const upView: N = cameraViewMatrix.mul(vec4(0, 1, 0, 0)).xyz;
  mat.mrtNode = mrt({ normal: vec4(packNormalToRGB(upView), 0), mask: vec4(1, 1, 0, alpha) });

  const sprites = new THREE.Sprite(mat);
  sprites.count = 0;
  sprites.frustumCulled = false;
  sprites.name = 'fireflies';
  scene.add(sprites);
  return new ChunkBuffer([baseA, rndA], (n) => (sprites.count = n));
}
