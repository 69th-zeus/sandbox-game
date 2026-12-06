import * as THREE from 'three/webgpu';
import { color, instancedDynamicBufferAttribute, mrt, uv, vec4 } from 'three/tsl';
import type { N } from '../painterly/types';

export type ParticleKind = 'chips' | 'sparks' | 'dust' | 'needles';

interface Spec {
  cap: number;
  life: [number, number]; // s
  size: [number, number]; // m
  speed: number; // default launch speed, m/s
  cone: number; // half-angle around dir, rad
  gravity: number; // m/s^2 (negative = rises)
  drag: number; // 1/s
  bounce: number; // restitution on the ground; 0 = settle on contact, -1 = no ground test
  spin: number; // max tumble rate, rad/s
}

const SPEC: Record<ParticleKind, Spec> = {
  chips: { cap: 300, life: [2, 3], size: [0.03, 0.07], speed: 3.5, cone: 0.9, gravity: 9.8, drag: 0.4, bounce: 0.35, spin: 18 },
  sparks: { cap: 300, life: [0.2, 0.35], size: [0.006, 0.012], speed: 7, cone: 0.6, gravity: 5, drag: 2, bounce: 0.3, spin: 0 },
  dust: { cap: 200, life: [0.7, 0.9], size: [0.25, 0.45], speed: 1.2, cone: 1.3, gravity: -0.4, drag: 3, bounce: -1, spin: 0 },
  needles: { cap: 300, life: [1.7, 2.3], size: [0.035, 0.06], speed: 1.5, cone: 1.4, gravity: 2.5, drag: 3, bounce: 0, spin: 6 },
};

/** Box proportions (x, y, z) times size. Sparks stretch z along velocity instead. */
const SHAPE: Record<ParticleKind, [number, number, number]> = {
  chips: [1, 0.22, 0.5], sparks: [1, 1, 1], dust: [1, 1, 1], needles: [0.18, 0.18, 1],
};
const PALETTE: Record<ParticleKind, [number, number]> = {
  chips: [0xdcc196, 0x6b4a2e], // fresh inner wood .. bark
  sparks: [0xfff2c8, 0xffb24a], // white-gold
  dust: [0x8f826f, 0x8f826f],
  needles: [0x2c4524, 0x4d6230],
};
const SPARK_HDR = 4; // sparks are emissive: well over 1 so they bloom

// ponytail: no ink on any FX (normal w = 0). Opaque chips/needles write normal.a = 0 = "never ink" (see finish.ts);
// transparent ones blend it as a no-op under the pass's MaterialBlending.
const NO_INK = vec4(0);

const _m = new THREE.Matrix4(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
const _e = new THREE.Euler(), _c = new THREE.Color(), _c2 = new THREE.Color();
const _d = new THREE.Vector3(), _t1 = new THREE.Vector3(), _t2 = new THREE.Vector3();
const _Z = new THREE.Vector3(0, 0, 1);

/** CPU-simulated pool, struct of arrays; live particles are always 0..n-1 (swap-remove). */
class Pool {
  n = 0;
  pos: Float32Array; vel: Float32Array; rot: Float32Array; spin: Float32Array; col: Float32Array;
  age: Float32Array; life: Float32Array; size: Float32Array; seed: Float32Array; hops: Uint8Array;
  private fields: [Float32Array | Uint8Array, number][];

  constructor(readonly kind: ParticleKind, readonly spec: Spec, readonly draw: THREE.InstancedMesh | THREE.Sprite) {
    const c = spec.cap;
    this.pos = new Float32Array(c * 3); this.vel = new Float32Array(c * 3);
    this.rot = new Float32Array(c * 3); this.spin = new Float32Array(c * 3); this.col = new Float32Array(c * 3);
    this.age = new Float32Array(c); this.life = new Float32Array(c); this.size = new Float32Array(c);
    this.seed = new Float32Array(c); this.hops = new Uint8Array(c);
    this.fields = [[this.pos, 3], [this.vel, 3], [this.rot, 3], [this.spin, 3], [this.col, 3],
      [this.age, 1], [this.life, 1], [this.size, 1], [this.seed, 1], [this.hops, 1]];
  }

  kill(i: number) {
    const j = --this.n;
    if (i !== j) for (const [a, w] of this.fields) a.copyWithin(i * w, j * w, j * w + w);
  }
}

/**
 * Hit debris: one instanced pool per kind (chips/sparks/needles = InstancedMesh boxes,
 * dust = instanced Sprite, camera-facing in TSL like fireflies.ts). Only live instances are written and uploaded.
 */
export class Particles {
  readonly object = new THREE.Group();
  private pools: Record<ParticleKind, Pool>;
  private ground: (x: number, z: number) => number;
  private dustA: THREE.InstancedBufferAttribute; // xyz centre, w size
  private dustB: THREE.InstancedBufferAttribute; // alpha

  constructor(opts: { ground?: (x: number, z: number) => number } = {}) {
    this.ground = opts.ground ?? (() => -Infinity);
    this.object.name = 'particles';
    const box = new THREE.BoxGeometry();

    const lit = (kind: ParticleKind) => {
      const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.85 });
      m.mrtNode = mrt({ normal: NO_INK, mask: vec4(0, 1, 1, 1) }); // bypass Kuwahara: slivers this small vanish under it
      return this.instanced(kind, box, m);
    };

    const sparkMat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
    sparkMat.mrtNode = mrt({ normal: NO_INK, mask: vec4(1, 1, 1, 1) }); // full bloom, bypass Kuwahara

    // dust: soft round billboards, colour constant, per-instance centre/size/alpha
    const cap = SPEC.dust.cap;
    this.dustA = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.dustB = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1).setUsage(THREE.DynamicDrawUsage);
    const A: N = instancedDynamicBufferAttribute(this.dustA);
    const B: N = instancedDynamicBufferAttribute(this.dustB);
    const dustMat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false });
    dustMat.positionNode = A.xyz;
    dustMat.scaleNode = A.w;
    dustMat.colorNode = color(PALETTE.dust[0]);
    const r: N = uv().sub(0.5).length().mul(2).oneMinus().clamp(0, 1);
    dustMat.opacityNode = r.mul(r).mul(B);
    dustMat.mrtNode = mrt({ normal: NO_INK, mask: vec4(0) }); // painted, not crisp: leave the mask alone
    const dust = new THREE.Sprite(dustMat);
    dust.count = 0;
    dust.frustumCulled = false;
    dust.visible = false;
    this.object.add(dust);

    this.pools = {
      chips: new Pool('chips', SPEC.chips, lit('chips')),
      sparks: new Pool('sparks', SPEC.sparks, this.instanced('sparks', box, sparkMat)),
      dust: new Pool('dust', SPEC.dust, dust),
      needles: new Pool('needles', SPEC.needles, lit('needles')),
    };
  }

  private instanced(kind: ParticleKind, geo: THREE.BufferGeometry, mat: THREE.Material) {
    const cap = SPEC[kind].cap;
    const mesh = new THREE.InstancedMesh(geo, mat, cap);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3).setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false; // instances move every frame; a stale bounding sphere would cull live debris
    mesh.visible = false;
    mesh.name = `particles:${kind}`;
    this.object.add(mesh);
    return mesh;
  }

  emit(kind: ParticleKind, pos: THREE.Vector3, dir: THREE.Vector3, count: number, speed?: number): void {
    const P = this.pools[kind], S = P.spec;
    // cone basis around dir (fallback: up)
    _d.copy(dir); if (_d.lengthSq() < 1e-8) _d.set(0, 1, 0); _d.normalize();
    _t1.set(Math.abs(_d.y) < 0.9 ? 0 : 1, Math.abs(_d.y) < 0.9 ? 1 : 0, 0).cross(_d).normalize();
    _t2.crossVectors(_d, _t1);
    const cosMax = Math.cos(S.cone), v0 = speed ?? S.speed;
    const n = Math.min(Math.floor(count), S.cap - P.n); // ponytail: full pool drops new emits; recycle the oldest if hits ever starve
    for (let c = 0; c < n; c++) {
      const i = P.n++;
      const ct = 1 - Math.random() * (1 - cosMax), st = Math.sqrt(1 - ct * ct), ph = Math.random() * Math.PI * 2;
      const sp = v0 * (0.5 + Math.random() * 0.7);
      _p.copy(_d).multiplyScalar(ct).addScaledVector(_t1, st * Math.cos(ph)).addScaledVector(_t2, st * Math.sin(ph)).multiplyScalar(sp);
      _p.toArray(P.vel, i * 3);
      P.pos[i * 3] = pos.x + (Math.random() - 0.5) * 0.06;
      P.pos[i * 3 + 1] = pos.y + (Math.random() - 0.5) * 0.06;
      P.pos[i * 3 + 2] = pos.z + (Math.random() - 0.5) * 0.06;
      for (let k = 0; k < 3; k++) {
        P.rot[i * 3 + k] = Math.random() * Math.PI * 2;
        P.spin[i * 3 + k] = (Math.random() * 2 - 1) * S.spin;
      }
      P.age[i] = 0;
      P.life[i] = S.life[0] + Math.random() * (S.life[1] - S.life[0]);
      P.size[i] = S.size[0] + Math.random() * (S.size[1] - S.size[0]);
      P.seed[i] = Math.random();
      P.hops[i] = 0;
      const pal = PALETTE[kind];
      // chips: mostly pale fresh wood, a few bark flakes
      const mixT = kind === 'chips' ? (Math.random() < 0.7 ? Math.random() * 0.3 : 0.75 + Math.random() * 0.25) : Math.random();
      _c.setHex(pal[0]).lerp(_c2.setHex(pal[1]), mixT).toArray(P.col, i * 3);
    }
  }

  update(dt: number): void {
    dt = Math.min(dt, 0.05); // a hitch must not tunnel debris through the ground
    for (const kind of Object.keys(this.pools) as ParticleKind[]) {
      const P = this.pools[kind];
      if (P.n) this.simulate(P, dt);
      this.write(P);
    }
  }

  private simulate(P: Pool, dt: number) {
    const S = P.spec, damp = Math.exp(-S.drag * dt);
    for (let i = 0; i < P.n;) {
      if ((P.age[i] += dt) >= P.life[i]) { P.kill(i); continue; } // swapped-in particle gets simulated at i next
      const o = i * 3, v = P.vel, p = P.pos;
      if (P.kind === 'needles') { // flutter: slow sideways sway while drifting down
        const a = P.age[i] * 6 + P.seed[i] * 40;
        v[o] += Math.sin(a) * 4 * dt;
        v[o + 2] += Math.cos(a * 0.8) * 4 * dt;
      }
      v[o] *= damp; v[o + 1] = v[o + 1] * damp - S.gravity * dt; v[o + 2] *= damp;
      p[o] += v[o] * dt; p[o + 1] += v[o + 1] * dt; p[o + 2] += v[o + 2] * dt;
      for (let k = 0; k < 3; k++) P.rot[o + k] += P.spin[o + k] * dt;

      if (S.bounce >= 0) {
        const floor = this.ground(p[o], p[o + 2]) + P.size[i] * 0.12;
        if (p[o + 1] < floor) {
          p[o + 1] = floor;
          if (v[o + 1] < -0.8 && P.hops[i] < 2 && S.bounce > 0) {
            v[o + 1] *= -S.bounce; v[o] *= 0.6; v[o + 2] *= 0.6;
            for (let k = 0; k < 3; k++) P.spin[o + k] *= 0.5;
            P.hops[i]++;
          } else { // settle flat and stay put until faded
            v[o] = v[o + 1] = v[o + 2] = 0;
            P.spin[o] = P.spin[o + 1] = P.spin[o + 2] = 0;
            P.rot[o] = P.rot[o + 2] = 0;
          }
        }
      }
      i++;
    }
  }

  private write(P: Pool) {
    const n = P.n, d = P.draw;
    d.visible = n > 0;
    d.count = n;
    if (!n) return;
    if (d instanceof THREE.Sprite) { // dust
      const A = this.dustA.array as Float32Array, B = this.dustB.array as Float32Array;
      for (let i = 0; i < n; i++) {
        const t = P.age[i] / P.life[i];
        A[i * 4] = P.pos[i * 3]; A[i * 4 + 1] = P.pos[i * 3 + 1]; A[i * 4 + 2] = P.pos[i * 3 + 2];
        A[i * 4 + 3] = P.size[i] * (1 + 1.6 * t); // expands
        B[i] = 0.35 * Math.min(1, t / 0.15) * (1 - t) * (1 - t); // quick fade in, slow fade out
      }
      upload(this.dustA, n * 4); upload(this.dustB, n);
      return;
    }
    const M = d.instanceMatrix.array as Float32Array, C = d.instanceColor!.array as Float32Array;
    const sh = SHAPE[P.kind];
    for (let i = 0; i < n; i++) {
      const o = i * 3, life = P.life[i] - P.age[i], sz = P.size[i];
      _p.fromArray(P.pos, o);
      if (P.kind === 'sparks') { // thin streak along velocity, fading to black (additive = fading out)
        _d.fromArray(P.vel, o);
        const speed = _d.length();
        _q.setFromUnitVectors(_Z, speed > 1e-4 ? _d.divideScalar(speed) : _Z);
        _s.set(sz, sz, THREE.MathUtils.clamp(speed * 0.035, 0.04, 0.35));
        const k = (life / P.life[i]) ** 1.5 * SPARK_HDR;
        C[o] = P.col[o] * k; C[o + 1] = P.col[o + 1] * k; C[o + 2] = P.col[o + 2] * k;
      } else { // chips / needles: tumble, shrink out over the last 0.35 s
        _q.setFromEuler(_e.set(P.rot[o], P.rot[o + 1], P.rot[o + 2]));
        const f = sz * Math.min(1, life / 0.35);
        _s.set(sh[0] * f, sh[1] * f, sh[2] * f);
        C[o] = P.col[o]; C[o + 1] = P.col[o + 1]; C[o + 2] = P.col[o + 2];
      }
      _m.compose(_p, _q, _s).toArray(M, i * 16);
    }
    upload(d.instanceMatrix, n * 16); upload(d.instanceColor!, n * 3);
  }
}

function upload(a: THREE.BufferAttribute, count: number) {
  a.clearUpdateRanges();
  a.addUpdateRange(0, count);
  a.needsUpdate = true;
}
