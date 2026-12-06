import * as THREE from 'three/webgpu';
import { mix, mrt, smoothstep, uniform, uv, vec4 } from 'three/tsl';
import type { N } from '../painterly/types';

const MAX_SAMPLES = 64; // history ring: 0.12 s at up to ~500 fps
const MAX_POINTS = 256; // ribbon cross-sections after subdivision
const SUB_LEN = 0.04; // m of tip travel per sub-step
const MAX_SUB = 12; // sub-steps per frame (a 1 m blade whipping 0.5 m between frames)
const ATTACK = 0.03; // s to full strength when the damaging window opens
const RELEASE = 0.08; // s to fade the head out when it closes
const SHED_STEP = 0.1; // m of tip travel per shed ember at weight 0.5 (heavier = denser)
const GOLD = new THREE.Color(0xe8d2a8); // cool steel .. pale gold body
const BLOOD = new THREE.Color(0x7a0c0c), BLOOD_EDGE = new THREE.Color(0xff8a70);
const WHITE = new THREE.Color(0xffffff);

interface Sample { hilt: THREE.Vector3; tip: THREE.Vector3; t: number; level: number }

/**
 * Two-edge sword ribbon over the last `duration` s of blade samples, centripetal Catmull-Rom subdivided
 * between frames so fast swings stay curved. Pale cool steel, emissive, a little bloom, bypasses Kuwahara and ink (mask.b).
 */
export class SwordTrail {
  readonly mesh: THREE.Mesh;
  private duration: number;
  private samples: Sample[] = []; // oldest first
  private spare: Sample[] = [];
  private level = 0;
  private last = -Infinity;
  private hiltCurve = new THREE.CatmullRomCurve3([], false, 'centripetal');
  private tipCurve = new THREE.CatmullRomCurve3([], false, 'centripetal');
  private pos = new THREE.BufferAttribute(new Float32Array(MAX_POINTS * 6), 3).setUsage(THREE.DynamicDrawUsage);
  private fade = new THREE.BufferAttribute(new Float32Array(MAX_POINTS * 4), 2).setUsage(THREE.DynamicDrawUsage);
  private a = new THREE.Vector3();
  private b = new THREE.Vector3();
  private ghosts = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  private baseDuration: number;
  private reach = 1; // tip edge distance from the hilt, x blade length (heavier swings reach a touch past the tip)
  private shedEvery = SHED_STEP;
  private shedAcc = 0;
  private prevTip = new THREE.Vector3();
  private shedP = new THREE.Vector3();
  private shedV = new THREE.Vector3();
  private reachTip = new THREE.Vector3();
  private steel: THREE.Color;
  private warm = 0;
  private uBody = uniform(new THREE.Color());
  private uEdge = uniform(new THREE.Color());
  private uLow = uniform(0); // 0 = ribbon covers the whole blade, ~0.5 = a band near the tip
  private uBright = uniform(1);
  /** 0..1 blood tint; the fx layer sets it to 1 on a flesh hit and lets it decay */
  blood = 0;
  /** embers shed along the tip edge while the strike is active (world pos, tip velocity m/s); set by the fx layer */
  onShed: ((pos: THREE.Vector3, vel: THREE.Vector3) => void) | null = null;

  constructor(opts: { duration?: number; color?: THREE.ColorRepresentation } = {}) {
    this.duration = this.baseDuration = opts.duration ?? 0.12;
    this.steel = new THREE.Color(opts.color ?? 0xc6d4e6); // cool steel
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', this.pos);
    g.setAttribute('uv', this.fade); // x = alpha (age * level), y = 0 hilt .. 1 tip
    const idx = new Uint16Array((MAX_POINTS - 1) * 6);
    for (let k = 0; k < MAX_POINTS - 1; k++) idx.set([2 * k, 2 * k + 1, 2 * k + 2, 2 * k + 1, 2 * k + 3, 2 * k + 2], k * 6);
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.setDrawRange(0, 0);

    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false });
    const alpha: N = uv().x;
    const edge: N = uv().y;
    // steel (or blood) body, white-hot along the cutting edge; > 1 so it glows a touch, brighter on heavy swings
    m.colorNode = mix(this.uBody, this.uEdge, smoothstep(0.75, 1, edge)).mul(this.uBright.mul(1.5));
    const body: N = edge.sub(this.uLow).div(this.uLow.oneMinus()).clamp(0, 1);
    const a: N = alpha.mul(body).mul(body.mul(0.6).add(0.4)).mul(0.9); // fades toward the hilt
    m.opacityNode = a;
    // normal w = 0: no-op under the pass's MaterialBlending (no ink around the ribbon); mask: bloom 0.3, crisp 1, bypass 1
    m.mrtNode = mrt({ normal: vec4(0), mask: vec4(0.3, 1, 1, a) });

    this.mesh = new THREE.Mesh(g, m);
    this.mesh.name = 'swordTrail';
    this.mesh.frustumCulled = false; // world-space verts, mesh stays at the origin
    this.mesh.visible = false;
  }

  /**
   * Per-attack look, call when a swing starts: heavier = wider band, brighter, longer-lived, reaching a touch
   * past the tip, denser embers. The attack name picks a stable tint between cool steel and pale gold.
   */
  style(weight: number, attack: string): void {
    const w = THREE.MathUtils.clamp(weight, 0, 1);
    this.duration = this.baseDuration * (0.85 + 0.9 * w);
    this.reach = 1 + 0.12 * w;
    this.uLow.value = 0.45 * (1 - w);
    this.uBright.value = 0.85 + 0.6 * w;
    this.shedEvery = SHED_STEP / (0.5 + w);
    let h = 0;
    for (let i = 0; i < attack.length; i++) h = (h * 31 + attack.charCodeAt(i)) >>> 0;
    this.warm = attack ? (h % 1000) / 1000 * 0.6 + 0.4 * w : 0.4 * w;
  }

  /** call every frame with the blade's world hilt and tip points; active = the swing's damaging window */
  push(hilt: THREE.Vector3, tip: THREE.Vector3, active: boolean, time: number): void {
    const dt = Number.isFinite(this.last) ? Math.max(0, time - this.last) : 0;
    this.level = active ? Math.min(1, this.level + dt / ATTACK) : Math.max(0, this.level - dt / RELEASE);
    const S = this.samples;
    while (S.length && time - S[0].t >= this.duration) this.spare.push(S.shift()!);
    let live = this.level > 0;
    for (let i = 0; i < S.length && !live; i++) live = S[i].level > 0;
    // tint: blood over steel/gold body; the edge goes from white-hot to a hot red
    const body = this.uBody.value as THREE.Color, edgeC = this.uEdge.value as THREE.Color;
    body.copy(this.steel).lerp(GOLD, this.warm).lerp(BLOOD, this.blood * 0.85);
    edgeC.copy(WHITE).lerp(BLOOD_EDGE, this.blood * 0.7);
    if (this.reach !== 1) tip = this.reachTip.subVectors(tip, hilt).multiplyScalar(this.reach).add(hilt);
    this.shed(tip, dt);
    if (live) {
      let s: Sample;
      if (dt === 0 && S.length) s = S[S.length - 1]; // same timestamp: overwrite, no zero-length segment
      else {
        s = S.length >= MAX_SAMPLES ? S.shift()! : this.spare.pop() ?? { hilt: new THREE.Vector3(), tip: new THREE.Vector3(), t: 0, level: 0 };
        S.push(s);
      }
      s.hilt.copy(hilt); s.tip.copy(tip); s.t = time; s.level = this.level;
    }
    this.last = time;
    this.build(time, live);
  }

  /** embers every `shedEvery` m of tip travel while the damaging window is (mostly) open */
  private shed(tip: THREE.Vector3, dt: number) {
    if (this.onShed && this.level > 0.5 && dt > 0) {
      const d = this.prevTip.distanceTo(tip);
      this.shedV.subVectors(tip, this.prevTip).divideScalar(dt);
      this.shedAcc += d;
      // ponytail: max 8 per frame; a 2 m/frame whip just sheds sparser
      for (let k = 0; this.shedAcc >= this.shedEvery && k < 8; k++) {
        this.shedAcc -= this.shedEvery;
        const f = d > 0 ? 1 - this.shedAcc / d : 1;
        this.onShed(this.shedP.lerpVectors(this.prevTip, tip, THREE.MathUtils.clamp(f, 0, 1)), this.shedV);
      }
      if (this.shedAcc > this.shedEvery) this.shedAcc = 0;
    } else this.shedAcc = 0;
    this.prevTip.copy(tip);
  }

  private build(now: number, live: boolean) {
    const S = this.samples, n = S.length;
    if (!live || n < 2) { this.mesh.visible = false; return; }
    // curve = [ghost, ...samples, ghost]: quadratic ghosts keep the end segments (the head!) as curved as the
    // inner ones; three's own linear end extrapolation sagged the head ~2% inside a 30 deg/frame arc
    const G = this.ghosts;
    const fill = (c: THREE.CatmullRomCurve3, key: 'hilt' | 'tip', tail: THREE.Vector3, head: THREE.Vector3) => {
      c.points.length = 0;
      c.points.push(extend(tail, S[0][key], S[1][key], S[2]?.[key]));
      for (const s of S) c.points.push(s[key]);
      c.points.push(extend(head, S[n - 1][key], S[n - 2][key], S[n - 3]?.[key]));
    };
    fill(this.hiltCurve, 'hilt', G[0], G[1]);
    fill(this.tipCurve, 'tip', G[2], G[3]);

    // newest segment first, so if MAX_POINTS runs out it is the (faded) tail that gets cut
    let k = 0;
    const P = this.pos.array as Float32Array, F = this.fade.array as Float32Array;
    const put = (x: number, t: number, level: number) => { // x = fractional sample index
      const u = (x + 1) / (n + 1);
      this.hiltCurve.getPoint(u, this.a).toArray(P, k * 6);
      this.tipCurve.getPoint(u, this.b).toArray(P, k * 6 + 3);
      const age = Math.min(1, (now - t) / this.duration);
      F[k * 4] = F[k * 4 + 2] = level * (1 - age) * Math.sqrt(1 - age);
      F[k * 4 + 1] = 0; F[k * 4 + 3] = 1;
      k++;
    };
    put(n - 1, S[n - 1].t, S[n - 1].level);
    for (let i = n - 1; i > 0 && k < MAX_POINTS; i--) {
      const p = S[i - 1], q = S[i];
      const steps = Math.min(MAX_SUB, Math.max(1, Math.ceil(p.tip.distanceTo(q.tip) / SUB_LEN)));
      for (let j = 1; j <= steps && k < MAX_POINTS; j++) {
        const f = j / steps; // f = 1 lands exactly on sample i - 1
        put(i - f, q.t + (p.t - q.t) * f, q.level + (p.level - q.level) * f);
      }
    }

    this.pos.clearUpdateRanges(); this.pos.addUpdateRange(0, k * 6); this.pos.needsUpdate = true;
    this.fade.clearUpdateRanges(); this.fade.addUpdateRange(0, k * 4); this.fade.needsUpdate = true;
    this.mesh.geometry.setDrawRange(0, (k - 1) * 6);
    this.mesh.visible = true;
  }
}

/** Point past end `a` (b, c = next samples inward): quadratic, or linear with only two samples. */
function extend(out: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, c?: THREE.Vector3): THREE.Vector3 {
  return c ? out.subVectors(a, b).multiplyScalar(3).add(c) : out.subVectors(a, b).add(a);
}

/** Dev check (throws on failure): a 180 deg swing at 60 fps stays on its arc between frames, then hides. */
export function trailSelfCheck(): void {
  const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(`trailSelfCheck: ${msg}`); };
  const trail = new SwordTrail();
  let shed = 0;
  trail.onShed = () => shed++;
  const hilt = new THREE.Vector3(), tip = new THREE.Vector3();
  const at = (ang: number) => { hilt.set(Math.cos(ang) * 0.2, 1, Math.sin(ang) * 0.2); tip.set(Math.cos(ang), 1, Math.sin(ang)); };
  // 180 deg in 0.1 s at 60 fps = 30 deg per frame: the chord midpoints would sit 3.4% inside the arc
  for (let f = 0; f <= 6; f++) { at((Math.PI * f) / 6); trail.push(hilt, tip, true, f / 60); }
  assert(trail.mesh.visible, 'visible while swinging');
  const pos = trail.mesh.geometry.getAttribute('position');
  const pts = trail.mesh.geometry.drawRange.count / 6 + 1;
  assert(pts > 7 * 2, `subdivided between frames (${pts} points)`);
  let worst = 0;
  for (let k = 0; k < pts; k++) worst = Math.max(worst, Math.abs(Math.hypot(pos.getX(2 * k + 1), pos.getZ(2 * k + 1)) - 1));
  assert(worst < 0.01, `tip edge stays on the arc (worst ${(worst * 100).toFixed(2)}%)`);
  const uvs = trail.mesh.geometry.getAttribute('uv');
  assert(uvs.getX(0) > uvs.getX(2 * (pts - 1)), 'newest end brighter than the tail');
  // tip travels ~3.1 m; embers start once the window is half open (frame 1), one per SHED_STEP (default style)
  assert(shed > 15 && shed < 50, `embers shed along the tip (${shed})`);
  for (let f = 7; f <= 30; f++) trail.push(hilt, tip, false, f / 60);
  assert(!trail.mesh.visible, 'hidden once the swing ends and history ages out');
  const n = shed;
  for (let f = 31; f <= 40; f++) { at(f); trail.push(hilt, tip, false, f / 60); }
  assert(shed === n, 'no embers outside the damaging window');
}
