import * as THREE from 'three/webgpu';
import { color, instancedDynamicBufferAttribute, mix, mrt, sin, smoothstep, uv, vec2, vec4 } from 'three/tsl';
import { vnoise } from '../painterly/finish';
import type { N } from '../painterly/types';

const CAP = 8; // live marks per layer
const TOWARD_CAM = 0.25; // m: pulled toward the camera so the body that was cut doesn't swallow the mark

const _x = new THREE.Vector3(), _y = new THREE.Vector3(), _z = new THREE.Vector3(), _m = new THREE.Matrix4();

/** one instanced layer of camera-facing quads; live marks are 0..n-1 (swap-remove) */
class Layer {
  n = 0;
  readonly mesh: THREE.InstancedMesh;
  readonly attr = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4).setUsage(THREE.DynamicDrawUsage); // t 0..1, seed, intensity, tint
  // per mark: pos xyz, dir xyz, age, life, len, wid, roll, seed, intensity, tint, grow
  private s = new Float32Array(CAP * 15);

  constructor(mat: THREE.Material, name: string) {
    this.mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), mat, CAP);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.name = name;
  }

  add(pos: THREE.Vector3, dir: THREE.Vector3, life: number, len: number, wid: number, roll: number, intensity: number, tint: number, grow: number) {
    const i = this.n < CAP ? this.n++ : 0; // full: overwrite the first (oldest-ish; 8 live marks never happens in play)
    this.s.set([pos.x, pos.y, pos.z, dir.x, dir.y, dir.z, 0, life, len, wid, roll, Math.random(), intensity, tint, grow], i * 15);
  }

  update(dt: number, cam: THREE.Vector3, camRight: THREE.Vector3) {
    const s = this.s, A = this.attr.array as Float32Array, M = this.mesh.instanceMatrix.array as Float32Array;
    for (let i = 0; i < this.n;) {
      const o = i * 15;
      if ((s[o + 6] += dt) >= s[o + 7]) { // dead: swap the last one in
        if (i !== --this.n) s.copyWithin(o, this.n * 15, this.n * 15 + 15);
        continue;
      }
      const t = s[o + 6] / s[o + 7];
      _z.set(cam.x - s[o], cam.y - s[o + 1], cam.z - s[o + 2]).normalize();
      _x.set(s[o + 3], s[o + 4], s[o + 5]);
      _x.addScaledVector(_z, -_x.dot(_z)); // cut direction as seen on screen
      if (_x.lengthSq() < 1e-6) _x.copy(camRight);
      _x.normalize();
      _y.crossVectors(_z, _x); // roll the quad around the view axis
      const c = Math.cos(s[o + 10]), sn = Math.sin(s[o + 10]);
      _x.multiplyScalar(c).addScaledVector(_y, sn);
      _y.crossVectors(_z, _x);
      const g = 1 + s[o + 14] * (1 - (1 - t) ** 3); // eased growth
      _x.multiplyScalar(s[o + 8] * g); _y.multiplyScalar(s[o + 9]);
      _m.makeBasis(_x, _y, _z).setPosition(s[o] + _z.x * TOWARD_CAM, s[o + 1] + _z.y * TOWARD_CAM, s[o + 2] + _z.z * TOWARD_CAM);
      _m.toArray(M, i * 16);
      A[i * 4] = t; A[i * 4 + 1] = s[o + 11]; A[i * 4 + 2] = s[o + 12]; A[i * 4 + 3] = s[o + 13];
      i++;
    }
    this.mesh.count = this.n;
    this.mesh.visible = this.n > 0;
    if (!this.n) return;
    upload(this.mesh.instanceMatrix, this.n * 16); upload(this.attr, this.n * 4);
  }
}

/**
 * Hit-point marks, crisp (mask.b bypass): a white-hot slash streak drawn along the cut (additive, blooms) and a
 * brief sumi-ink splash (dark, normal blending). Camera-facing quads, two instanced draws, only while live.
 * Animated with real time so they play through the hit-stop freeze.
 */
export class Flashes {
  readonly object = new THREE.Group();
  private slash: Layer;
  private ink: Layer;
  private right = new THREE.Vector3();

  constructor() {
    this.object.name = 'flashes';
    // slash: a thin tapered lens; the head draws across in the first ~30% of life, then the tail eats it
    const sm = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false });
    this.slash = new Layer(sm, 'fx:slash');
    const S: N = instancedDynamicBufferAttribute(this.slash.attr);
    const u: N = uv().x, v: N = uv().y.sub(0.5).abs().mul(2);
    const prof = sin(u.mul(Math.PI)).max(0).pow(0.8).mul(S.x.oneMinus()).add(0.001);
    const core = smoothstep(prof.mul(0.3), prof, v).oneMinus();
    const head = smoothstep(0, 0.08, S.x.mul(3.5).sub(u));
    const tail = smoothstep(0, 0.2, u.sub(S.x.mul(1.4).sub(0.35)));
    const sa: N = core.mul(head).mul(tail);
    const tint: N = mix(color(0xbcd2ff), color(0xffc27a), S.w); // cool steel .. gold
    sm.colorNode = mix(tint, color(0xffffff), core.mul(core)).mul(S.z);
    sm.opacityNode = sa;
    sm.mrtNode = mrt({ normal: vec4(0), mask: vec4(1, 1, 1, sa) }); // bloom, crisp, bypass Kuwahara + ink

    // ink: spiky radial splash that bursts out fast, then thins away
    const im = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false });
    this.ink = new Layer(im, 'fx:ink');
    const I: N = instancedDynamicBufferAttribute(this.ink.attr);
    const p: N = uv().sub(0.5).mul(2).add(vec2(1e-5, 0)); // nudge: normalize(0) is NaN
    const spikes = vnoise(p.normalize().mul(2.2).add(I.y.mul(40).add(3))); // noise round a circle: no atan seam
    const R = I.x.oneMinus().pow(3).oneMinus().mul(0.75);
    const radius = R.mul(spikes.mul(spikes).mul(0.75).add(0.45));
    const blot = vnoise(uv().mul(7).add(I.y.mul(20).add(1)));
    const ia: N = smoothstep(radius.sub(0.03), radius, p.length().add(blot.sub(0.5).mul(0.18))).oneMinus()
      .mul(smoothstep(0.55, 1, I.x).oneMinus()).mul(I.z);
    im.colorNode = mix(color(0x0b0707), color(0x2b0404), I.w); // sepia-black .. crimson-black
    im.opacityNode = ia;
    im.mrtNode = mrt({ normal: vec4(0), mask: vec4(0, 1, 1, ia) });

    this.object.add(this.slash.mesh, this.ink.mesh);
  }

  /**
   * White-hot streak along `dir` at `pos`. len/wid m, life s, roll rad around the view axis,
   * hdr brightness (2-6), warm 0 cool steel .. 1 gold.
   */
  streak(pos: THREE.Vector3, dir: THREE.Vector3, len: number, wid: number, life: number, roll: number, hdr: number, warm: number): void {
    this.slash.add(pos, dir, life, len, wid, roll, hdr, warm, 0.6);
  }

  /** dark ink splash, `size` m across at full burst; blood 0 sepia .. 1 crimson */
  splash(pos: THREE.Vector3, size: number, life: number, blood: number): void {
    this.ink.add(pos, _x.set(1, 0, 0), life, size, size, Math.random() * Math.PI * 2, 0.9, blood, 0);
  }

  /** real dt (keeps playing in hit-stop) */
  update(dt: number, camera: THREE.Camera): void {
    this.right.set(1, 0, 0).applyQuaternion(camera.quaternion);
    this.slash.update(dt, camera.position, this.right);
    this.ink.update(dt, camera.position, this.right);
  }

  live(): number { return this.slash.n + this.ink.n; }

  dispose(): void {
    for (const l of [this.slash, this.ink]) { l.mesh.geometry.dispose(); (l.mesh.material as THREE.Material).dispose(); }
    this.object.removeFromParent();
  }
}

function upload(a: THREE.BufferAttribute, count: number) {
  a.clearUpdateRanges();
  a.addUpdateRange(0, count);
  a.needsUpdate = true;
}
