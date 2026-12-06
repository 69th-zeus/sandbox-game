import * as THREE from 'three/webgpu';

const MAX_OFFSET = 0.12; // m
const MAX_ANGLE = THREE.MathUtils.degToRad(2);
const DECAY = 1.6; // trauma per second
// directional kick: under-damped spring (omega 20 rad/s, zeta 0.5): one punch, a small overshoot, settled in ~0.3 s
const KICK_K = 400, KICK_C = 20;
const KICK_V = 33; // impulse per metre of wanted peak offset (peak ~ v0 / omega * 0.6)
const MAX_KICK = 0.18; // m
const KICK_ROLL = 0.6; // rad of roll per metre of sideways kick

/** Smooth noise in [-1, 1]: three incommensurate sines per channel `k` (no per-frame randomness). */
function wave(t: number, k: number): number {
  return (Math.sin(t * 17.3 + k * 11.1) + 0.6 * Math.sin(t * 29.7 + k * 5.3) + 0.3 * Math.sin(t * 43.1 + k * 2.9)) / 1.9;
}

const _r = new THREE.Vector3();

/** Trauma camera shake (Squirrel Eiserloh): shake = trauma^2, trauma decays linearly. Plus a directional kick spring. */
export class Shake {
  /** accessibility multiplier 0..1 (trauma and kick) */
  scale = 1;
  trauma = 0;
  private kp = new THREE.Vector3(); // kick offset, world
  private kv = new THREE.Vector3();

  /** 0..1, accumulates, clamped to 1 */
  add(trauma: number): void {
    this.trauma = THREE.MathUtils.clamp(this.trauma + trauma, 0, 1);
  }

  /** Shove the camera along world `dir` (unit, usually the blow's travel), peaking near `amount` metres. */
  kick(dir: THREE.Vector3, amount: number): void {
    this.kv.addScaledVector(dir, amount * KICK_V);
  }

  /**
   * Apply on top of the camera after the rig positioned it, every frame. Offsets are relative to this frame's
   * rig pose, so it never drifts as long as something re-poses the camera every frame (CameraRig does;
   * OrbitControls does not: don't apply in ?orbit mode).
   */
  apply(camera: THREE.PerspectiveCamera, dt: number, time: number): void {
    this.trauma = Math.max(0, this.trauma - DECAY * dt);
    this.stepKick(dt);
    const s = this.trauma * this.trauma * this.scale;
    if (this.kp.lengthSq() > 0) {
      camera.position.addScaledVector(this.kp, this.scale);
      _r.set(1, 0, 0).applyQuaternion(camera.quaternion);
      camera.rotateZ(-_r.dot(this.kp) * KICK_ROLL * this.scale); // lean with a sideways blow
    }
    if (s <= 0) return;
    camera.translateX(wave(time, 0) * MAX_OFFSET * s);
    camera.translateY(wave(time, 1) * MAX_OFFSET * s);
    camera.rotateX(wave(time, 2) * MAX_ANGLE * s); // pitch
    camera.rotateY(wave(time, 3) * MAX_ANGLE * s); // yaw
    camera.rotateZ(wave(time, 4) * MAX_ANGLE * s); // roll
  }

  private stepKick(dt: number) {
    const p = this.kp, v = this.kv;
    if (p.lengthSq() === 0 && v.lengthSq() === 0) return;
    const n = Math.ceil(dt / 0.008); // semi-implicit Euler is unstable at omega * dt > 2: sub-step
    const h = dt / Math.max(1, n);
    for (let i = 0; i < n; i++) {
      v.addScaledVector(p, -KICK_K * h).multiplyScalar(Math.max(0, 1 - KICK_C * h));
      p.addScaledVector(v, h);
    }
    if (p.length() > MAX_KICK) p.setLength(MAX_KICK);
    if (p.lengthSq() < 1e-10 && v.lengthSq() < 1e-8) { p.set(0, 0, 0); v.set(0, 0, 0); }
  }
}

/** Dev check (throws on failure): decay, clamp, bounds, no drift, scale = 0, kick settles exactly. */
export function shakeSelfCheck(): void {
  const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(`shakeSelfCheck: ${msg}`); };
  const s = new Shake();
  s.add(0.7); s.add(0.7);
  assert(s.trauma === 1, 'trauma clamps to 1');
  const cam = new THREE.PerspectiveCamera();
  const home = new THREE.Vector3(1, 2, 3);
  const pose = () => { cam.position.copy(home); cam.quaternion.identity(); }; // what the rig does every frame
  pose(); s.apply(cam, 0.25, 0);
  assert(Math.abs(s.trauma - 0.6) < 1e-9, 'decays 1.6/s');
  let maxOff = 0;
  for (let f = 0; f < 60; f++) {
    pose(); s.apply(cam, 1 / 60, f / 60);
    maxOff = Math.max(maxOff, cam.position.distanceTo(home));
  }
  assert(s.trauma === 0, 'trauma reaches 0 within ~0.6 s');
  assert(maxOff > 0.005 && maxOff <= MAX_OFFSET * Math.SQRT2 + 1e-9, `offset in bounds (${maxOff})`);
  pose(); s.apply(cam, 1 / 60, 3);
  assert(cam.position.equals(home) && cam.quaternion.equals(new THREE.Quaternion()), 'no drift at rest');

  // kick: peaks near the asked amount along dir, overshoots a little, then rests exactly (also at a 10 fps hitch)
  const k = new Shake(), dir = new THREE.Vector3(1, 0, 0);
  k.kick(dir, 0.06);
  let peak = 0, back = 0;
  for (let f = 0; f < 90; f++) {
    pose(); k.apply(cam, f === 10 ? 0.1 : 1 / 60, 0);
    const x = cam.position.x - home.x;
    peak = Math.max(peak, x); back = Math.min(back, x);
  }
  assert(peak > 0.03 && peak < 0.09, `kick peak ~0.06 m (${peak.toFixed(3)})`);
  assert(back < 0 && back > -peak, 'kick overshoots back a little');
  pose(); k.apply(cam, 1 / 60, 0);
  assert(cam.position.equals(home), 'kick settles to exactly zero');

  s.add(1); s.scale = 0; s.kick(dir, 0.1);
  pose(); s.apply(cam, 1 / 60, 1);
  assert(cam.position.equals(home), 'scale 0 = no shake');
}
