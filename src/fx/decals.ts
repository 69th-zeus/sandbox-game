import * as THREE from 'three/webgpu';
import { attribute, color, exp, instancedDynamicBufferAttribute, mix, mrt, smoothstep, uniform, uv, vec4 } from 'three/tsl';
import { vnoise } from '../painterly/finish';
import type { N } from '../painterly/types';

const SPLATS = 160; // live splat decals, oldest recycled
const POOLS = 8; // live pools, oldest recycled
const G = 9; // pool grid verts per side (128 tris a pool)
const FADE0 = 32, FADE1 = 40; // s of age: fade window
const SPREAD = 2.2; // pool spread rate: 1 - exp(-SPREAD t) = 96% at 1.5 s
// ponytail: fixed lift + polygon offset instead of projecting onto the terrain mesh; covers the 0.6 m mesh's linear-interp
// error for bumps over ~4 m wavelength. Raise it (or sample the mesh triangles) if pools clip into finer bumps.
const LIFT = 0.025; // m above ground()
const SPLAT_SIZE = 7; // splat diameter per m of droplet size

const _m = new THREE.Matrix4(), _n = new THREE.Vector3(), _t = new THREE.Vector3(), _b = new THREE.Vector3();

/**
 * Blood on the ground, two draws: splats (instanced quads on the local tangent plane) and pools (a small
 * terrain-conforming grid sampled from ground(x, z) per pool, all pools in one mesh). Both spread, dry darker and
 * fade in the shader from a birth time vs the `now` uniform, so nothing is uploaded per frame, only on spawn.
 * Painted (they go through Kuwahara); splats ask for the crisp radius so they stay readable.
 */
export class BloodDecals {
  readonly object = new THREE.Group();
  private now = uniform(0); // game seconds: frozen in hit-stop like the droplets that made them
  private t = 0;
  private splats: THREE.InstancedMesh;
  private splatInfo = new THREE.InstancedBufferAttribute(new Float32Array(SPLATS * 2), 2).setUsage(THREE.DynamicDrawUsage); // seed, birth
  private nextSplat = 0;
  private lastSplat = -Infinity;
  private pools: THREE.Mesh;
  private pPos = new THREE.BufferAttribute(new Float32Array(POOLS * G * G * 3), 3).setUsage(THREE.DynamicDrawUsage);
  private pNrm = new THREE.BufferAttribute(new Float32Array(POOLS * G * G * 3), 3).setUsage(THREE.DynamicDrawUsage);
  private pInfo = new THREE.BufferAttribute(new Float32Array(POOLS * G * G * 4), 4).setUsage(THREE.DynamicDrawUsage); // local xy -1..1, seed, birth
  private nextPool = 0;
  private lastPool = -Infinity;

  constructor(private ground: (x: number, z: number) => number) {
    this.object.name = 'bloodDecals';
    const now: N = this.now;

    // --- splats: irregular round blot, grows in 0.12 s, a darker rim where it dries first
    const S: N = instancedDynamicBufferAttribute(this.splatInfo);
    const sAge = now.sub(S.y);
    const q: N = uv().sub(0.5).mul(2);
    const n1 = vnoise(uv().mul(5).add(S.x.mul(31).add(3)));
    const n2 = vnoise(uv().mul(13).add(S.x.mul(17).add(7)));
    const sShape = q.length().mul(n1.mul(0.7).add(0.65)).add(n2.sub(0.5).mul(0.2));
    const sR = smoothstep(0, 0.12, sAge).mul(0.8);
    const sCov = smoothstep(sR.sub(0.08), sR, sShape).oneMinus();
    const sFade = smoothstep(FADE0, FADE1, sAge).oneMinus();
    const sm = new THREE.MeshStandardNodeMaterial({ transparent: true, depthWrite: false, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    sm.colorNode = mix(color(0x5a0808), color(0x220202), n2.mul(0.6).add(smoothstep(4, 25, sAge).mul(0.4)));
    sm.roughnessNode = mix(0.15, 0.55, smoothstep(5, 30, sAge)); // wet, then tacky
    const sa: N = sCov.mul(sFade).mul(0.92);
    sm.opacityNode = sa;
    sm.mrtNode = mrt({ normal: vec4(0), mask: vec4(0, 1, 0, sa) }); // no ink; crisp Kuwahara radius
    const quad = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.splats = new THREE.InstancedMesh(quad, sm, SPLATS);
    this.splats.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.splats.count = 0;
    this.splats.frustumCulled = false;
    this.splats.visible = false;
    this.splats.name = 'bloodSplats';

    // --- pools: lobed blot spreading from the centre, thick dark middle, oxidising toward brown-black
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', this.pPos);
    g.setAttribute('normal', this.pNrm);
    g.setAttribute('pinfo', this.pInfo);
    const idx = new Uint16Array(POOLS * (G - 1) * (G - 1) * 6);
    let k = 0;
    for (let p = 0; p < POOLS; p++) for (let j = 0; j < G - 1; j++) for (let i = 0; i < G - 1; i++) {
      const a = p * G * G + j * G + i;
      idx.set([a, a + G, a + 1, a + 1, a + G, a + G + 1], k);
      k += 6;
    }
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    const I: N = attribute('pinfo', 'vec4');
    const pAge = now.sub(I.w);
    const spread = exp(pAge.mul(-SPREAD)).oneMinus().max(0);
    const d = I.xy.length();
    const m1 = vnoise(I.xy.mul(1.7).add(I.z.mul(17).add(4))); // xy >= -1: keeps the noise input positive
    const m2 = vnoise(I.xy.mul(5).add(I.z.mul(9).add(9)));
    const pShape = d.mul(m1.mul(0.6).add(0.7)).add(m2.sub(0.5).mul(0.08).mul(d)); // 0 at the centre, lobed
    const pR = spread.mul(0.82);
    const pCov = smoothstep(pR.sub(0.05), pR, pShape).oneMinus();
    const thick = smoothstep(0.1, 0.7, pR.sub(pShape).div(pR.max(0.01)));
    const pm = new THREE.MeshStandardNodeMaterial({ transparent: true, depthWrite: false, metalness: 0, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
    pm.colorNode = mix(mix(color(0x640a0a), color(0x240202), thick), color(0x1c0705), smoothstep(6, 30, pAge).mul(0.6));
    pm.roughnessNode = mix(0.1, 0.45, smoothstep(8, 35, pAge)).add(m2.mul(0.1));
    pm.opacityNode = pCov.mul(smoothstep(FADE0, FADE1, pAge).oneMinus()).mul(0.94);
    pm.mrtNode = mrt({ normal: vec4(0), mask: vec4(0) }); // painted, no ink
    this.pools = new THREE.Mesh(g, pm);
    this.pools.frustumCulled = false; // world-space verts
    this.pools.visible = false;
    this.pools.name = 'bloodPools';
    this.object.add(this.pools, this.splats);
  }

  /** a droplet-sized blot at (x, z); horizontal velocity stretches it along the throw */
  splat(x: number, z: number, size: number, vx = 0, vz = 0): void {
    const i = this.nextSplat;
    this.nextSplat = (i + 1) % SPLATS;
    this.splats.count = Math.max(this.splats.count, i + 1);
    const y = this.normalAt(x, z);
    const sp = Math.hypot(vx, vz);
    if (sp > 0.05) _t.set(vx / sp, 0, vz / sp); else { const a = Math.random() * Math.PI * 2; _t.set(Math.cos(a), 0, Math.sin(a)); }
    _t.addScaledVector(_n, -_t.dot(_n)).normalize(); // onto the tangent plane
    _b.crossVectors(_t, _n);
    const d = size * SPLAT_SIZE * (0.7 + Math.random() * 0.7);
    _t.multiplyScalar(d * (1 + Math.min(1.5, sp * 0.25)));
    _b.multiplyScalar(d);
    _m.makeBasis(_t, _n, _b).setPosition(x + _n.x * 0.02, y + _n.y * 0.02, z + _n.z * 0.02);
    _m.toArray(this.splats.instanceMatrix.array, i * 16);
    range(this.splats.instanceMatrix, i * 16, 16);
    this.splatInfo.setXY(i, Math.random(), this.t);
    range(this.splatInfo, i * 2, 2);
    this.lastSplat = this.t;
    this.splats.visible = true;
  }

  /** a pool of `radius` m spreading from (x, z) over ~1.5 s, starting after `delay` s (let the body land first) */
  pool(x: number, z: number, radius: number, delay = 0): void {
    const p = this.nextPool;
    this.nextPool = (p + 1) % POOLS;
    const seed = Math.random(), birth = this.t + delay;
    const P = this.pPos.array as Float32Array, Nr = this.pNrm.array as Float32Array, I = this.pInfo.array as Float32Array;
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      const v = p * G * G + j * G + i, u = (i / (G - 1)) * 2 - 1, w = (j / (G - 1)) * 2 - 1;
      const wx = x + u * radius, wz = z + w * radius;
      const y = this.normalAt(wx, wz);
      P[v * 3] = wx; P[v * 3 + 1] = y + LIFT; P[v * 3 + 2] = wz;
      _n.toArray(Nr, v * 3);
      I[v * 4] = u; I[v * 4 + 1] = w; I[v * 4 + 2] = seed; I[v * 4 + 3] = birth;
    }
    const o = p * G * G;
    range(this.pPos, o * 3, G * G * 3); range(this.pNrm, o * 3, G * G * 3); range(this.pInfo, o * 4, G * G * 4);
    this.lastPool = Math.max(this.lastPool, birth);
    this.pools.visible = true;
  }

  /** dt = game time (0 in hit-stop) */
  update(dt: number): void {
    this.t += dt;
    this.now.value = this.t;
    if (this.t - this.lastSplat > FADE1) this.splats.visible = false;
    if (this.t - this.lastPool > FADE1) this.pools.visible = false;
  }

  /** forget everything (world regenerated) */
  clear(): void {
    this.splats.count = 0;
    this.nextSplat = this.nextPool = 0;
    this.lastSplat = this.lastPool = -Infinity;
    this.splats.visible = this.pools.visible = false;
    (this.pInfo.array as Float32Array).fill(-1e6); // births long gone: alpha 0 if a pool slot is drawn before rewrite
    this.pInfo.clearUpdateRanges(); this.pInfo.needsUpdate = true;
  }

  dispose(): void {
    this.splats.geometry.dispose(); (this.splats.material as THREE.Material).dispose();
    this.pools.geometry.dispose(); (this.pools.material as THREE.Material).dispose();
    this.object.removeFromParent();
  }

  /** ground height at (x, z); leaves the surface normal in _n */
  private normalAt(x: number, z: number): number {
    const e = 0.15, g = this.ground;
    _n.set(g(x - e, z) - g(x + e, z), 2 * e, g(x, z - e) - g(x, z + e)).normalize();
    return g(x, z);
  }

  /** dev / tests: slot state */
  peek() {
    return { splats: this.splats.count, nextSplat: this.nextSplat, nextPool: this.nextPool, splatInfo: this.splatInfo, pPos: this.pPos, pInfo: this.pInfo };
  }
}

function range(a: THREE.BufferAttribute, start: number, count: number) {
  a.addUpdateRange(start, count); // ranges accumulate until the next upload (two spawns in one frame both land)
  a.needsUpdate = true;
}

/** Dev check (throws on failure): splat and pool rings recycle the oldest slot; pools sit on a sloped ground. */
export function decalsSelfCheck(): void {
  const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(`decalsSelfCheck: ${msg}`); };
  const slope = (x: number) => 0.3 * x + 1;
  const d = new BloodDecals((x) => slope(x));
  for (let i = 0; i < SPLATS + 40; i++) { d.splat(i * 0.01, 0, 0.02, 1, 0); d.update(0.01); }
  let s = d.peek();
  assert(s.splats === SPLATS, `splat count capped at ${SPLATS} (${s.splats})`);
  assert(s.nextSplat === 40, 'splat ring wrapped');
  // slot 0 now holds splat #SPLATS (born at SPLATS * 0.01 s), slot 40 still the original #40
  assert(Math.abs(s.splatInfo.getY(0) - SPLATS * 0.01) < 1e-4, 'oldest splat slot recycled first');
  assert(Math.abs(s.splatInfo.getY(40) - 0.4) < 1e-4, 'younger splats untouched');
  for (let p = 0; p < POOLS + 3; p++) { d.pool(p * 10, 0, 1, 0.5); d.update(0.01); }
  s = d.peek();
  assert(s.nextPool === 3, 'pool ring wrapped');
  const v0 = 0; // first vertex of slot 0 = pool #POOLS at x = POOLS * 10 - 1 (local u = -1)
  assert(Math.abs(s.pPos.getX(v0) - (POOLS * 10 - 1)) < 1e-4, 'oldest pool slot recycled');
  let worst = 0;
  for (let v = 0; v < G * G; v++) worst = Math.max(worst, Math.abs(s.pPos.getY(v) - slope(s.pPos.getX(v)) - LIFT));
  assert(worst < 1e-4, `pool conforms to the ground (${worst})`);
  assert(s.pInfo.getW(0) > s.pInfo.getW(G * G * 3), 'recycled pool is the newest');
  d.update(FADE1 + 1);
  assert(!d.object.children.some((o) => o.visible), 'everything hides once faded');
  d.dispose();
}
