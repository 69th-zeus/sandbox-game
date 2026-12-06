import * as THREE from 'three/webgpu';
import {
  attribute, positionGeometry, positionLocal, cameraPosition, smoothstep, mix, vec3, float, color,
  hash, instanceIndex, vertexStage, normalViewGeometry, uniform,
} from 'three/tsl';
import { hash2, rng, type Field } from './height';
import type { WorldPart } from './index';
import { windSway, cloudShade } from './wind';
import { groundAt, trails } from './terrain';
import type { Collider } from '../game/controller';
import { painterlyMaterial } from '../painterly/material';
import type { N } from '../painterly/types';

/** Look-dev knobs (TSL uniforms, live-tweakable). */
export const grass = {
  /** tip sway in clump-heights per unit of windSway */
  sway: uniform(0.4),
  /** clumps shrink into their root between these camera distances (m) */
  fadeStart: uniform(55),
  fadeEnd: uniform(70),
};

const BLADES = 11;
const CELL = 0.75; // jittered-grid spacing (m); ~45k candidates on a 160 m patch before forest thinning

/**
 * One clump: BLADES chunky single-triangle spikes leaning outward, height normalised to 1
 * (instance scale = metres). Normals are a soft dome (mostly up), so a clump shades like one
 * painted blob instead of a dozen flickering blades.
 */
function clumpGeometry(seed: number) {
  const r = rng(seed);
  const pos: number[] = [];
  const nrm: number[] = [];
  const n = new THREE.Vector3();
  for (let i = 0; i < BLADES; i++) {
    const a = (i / BLADES) * Math.PI * 2 + (r() - 0.5) * 0.7;
    const ca = Math.cos(a), sa = Math.sin(a);
    const r0 = 0.03 + r() * 0.06; // base offset from the clump centre
    const lean = 0.1 + r() * 0.25; // outward lean of the tip
    const h = 0.45 + r() * 0.55;
    const w = 0.028 + r() * 0.03; // half base width: thin blades read as real grass, fat ones as toys
    const tri = [
      [ca * r0 + sa * w, 0, sa * r0 - ca * w],
      [ca * r0 - sa * w, 0, sa * r0 + ca * w],
      [ca * (r0 + lean), h, sa * (r0 + lean)],
    ];
    for (const v of tri) {
      pos.push(v[0], v[1], v[2]);
      n.set(v[0] * 1.6, 1, v[2] * 1.6).normalize();
      nrm.push(n.x, n.y, n.z);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  return g;
}

/** @param clear footprints (camps, ruins) where grass thins out so props on the ground stay readable */
export function buildGrass(scene: THREE.Object3D, field: Field, size: number, clear: Collider[] = []): WorldPart {
  const seed = field.seed;
  const half = size / 2;
  const cells = Math.floor(size / CELL);

  // scatter: one candidate per jittered cell, thinned under dense forest, taller in clearings
  const found: { x: number; y: number; z: number; s: number; yaw: number; w: number }[] = [];
  const trail = trails(seed); // same dirt trails the terrain paints and trees avoid
  // ponytail: M1 fixed patch, so density is concentrated around the origin (the reel reads as a carpet);
  // the camera-following field in M6 replaces this
  const NEAR_R = 24, NEAR_CELL = 0.42;
  const nearCells = Math.floor((2 * NEAR_R) / NEAR_CELL);
  const passes: [number, number, number, number][] = [[cells, CELL, -half, 0], [nearCells, NEAR_CELL, -NEAR_R, 1]];
  for (const [n, cell, x0, near] of passes) for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const hs = seed + near * 1000;
      const x = x0 + (i + hash2(i, j, hs + 11)) * cell;
      const z = x0 + (j + hash2(i, j, hs + 12)) * cell;
      if ((Math.hypot(x, z) < NEAR_R) !== (near === 1)) continue;
      const f = field.forestAt(x, z);
      let keep = (1 - 0.8 * THREE.MathUtils.smoothstep(f, 0.35, 0.85)) * (1 - 0.9 * trail(x, z));
      for (const c of clear) keep *= 0.15 + 0.85 * THREE.MathUtils.smoothstep(Math.hypot(c.x - x, c.z - z), c.r * 0.6, c.r);
      if (hash2(i, j, hs + 13) > keep) continue;
      found.push({
        x, z,
        // groundAt, not heightAt: the terrain dips 10 m in the outer 20 m band and grass would float there
        y: groundAt(field, size, x, z) - 0.03, // sink a little so slopes don't show floating roots
        s: (0.35 + 0.35 * hash2(i, j, hs + 14)) * (1.2 - 0.45 * f),
        yaw: hash2(i, j, hs + 15) * Math.PI * 2,
        w: 0.8 + 0.5 * hash2(i, j, hs + 16),
      });
    }
  }
  // ponytail: near-to-far order so early-z rejects hidden clumps; assumes the camera stays near the origin (true for M1's fixed patch)
  found.sort((a, b) => a.x * a.x + a.z * a.z - (b.x * b.x + b.z * b.z));

  const geo = clumpGeometry(seed + 17);
  const roots = new Float32Array(found.length * 4);
  geo.setAttribute('aRoot', new THREE.InstancedBufferAttribute(roots, 4)); // xyz root, w height (m)

  const mat = painterlyMaterial({ color: 0x334028, brushStrength: 0, rim: 0, roughness: 0.95, side: THREE.DoubleSide }); // rim 0: dome normals + rim = frosted grass
  const aRoot: N = attribute('aRoot', 'vec4');
  const root: N = aRoot.xyz;
  const h: N = positionGeometry.y; // 0 at the root, 1 at the tallest tip

  // colour, all per-vertex: dull green roots -> yellow-olive tips, per-clump hue, darker at the base (fake AO)
  const rnd: N = hash(instanceIndex);
  const base = mix(color(0x34521f), color(0x456a26), rnd);
  const tip = mix(color(0x9cbd4a), color(0xc2c65a), rnd);
  mat.colorNode = (vertexStage((mix as N)(base, tip, h.pow(1.4)).mul(h.mul(0.55).add(0.45))) as N).mul(cloudShade());
  // dome normals as authored: no brush noise, no back-face flip (DoubleSide would darken the far side of each blade)
  mat.normalNode = normalViewGeometry;

  // vertex: collapse far clumps into their root (saves fill), then sway tips by height^2
  const fade: N = float(1).sub(smoothstep(grass.fadeStart, grass.fadeEnd, (cameraPosition as N).xz.distance(root.xz)));
  const sway: N = windSway(root.xz).mul(h.mul(h).mul(aRoot.w).mul(grass.sway).mul(fade));
  mat.positionNode = root.add(positionLocal.sub(root).mul(fade)).add(vec3(sway.x, 0, sway.y));

  const mesh = new THREE.InstancedMesh(geo, mat, found.length);
  const m = new THREE.Matrix4();
  const sc = new THREE.Vector3();
  found.forEach((c, k) => {
    m.makeRotationY(c.yaw).scale(sc.set(c.s * c.w, c.s, c.s * c.w)).setPosition(c.x, c.y, c.z);
    mesh.setMatrixAt(k, m);
    roots.set([c.x, c.y, c.z, c.s], k * 4);
  });
  mesh.frustumCulled = false; // one mesh spans the whole patch and is displaced in the vertex shader
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.name = 'grass';
  scene.add(mesh);
  return {};
}
