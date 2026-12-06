import * as THREE from 'three/webgpu';

const MAX_OFFSET = 0.12; // m
const MAX_ANGLE = THREE.MathUtils.degToRad(2);
const DECAY = 1.6; // trauma per second

/** Smooth noise in [-1, 1]: three incommensurate sines per channel `k` (no per-frame randomness). */
function wave(t: number, k: number): number {
  return (Math.sin(t * 17.3 + k * 11.1) + 0.6 * Math.sin(t * 29.7 + k * 5.3) + 0.3 * Math.sin(t * 43.1 + k * 2.9)) / 1.9;
}

/** Trauma camera shake (Squirrel Eiserloh): shake = trauma^2, trauma decays linearly. */
export class Shake {
  /** accessibility multiplier 0..1 */
  scale = 1;
  trauma = 0;

  /** 0..1, accumulates, clamped to 1 */
  add(trauma: number): void {
    this.trauma = THREE.MathUtils.clamp(this.trauma + trauma, 0, 1);
  }

  /**
   * Apply on top of the camera after the rig positioned it, every frame. Offsets are relative to this frame's
   * rig pose, so it never drifts as long as something re-poses the camera every frame (CameraRig does;
   * OrbitControls does not: don't apply in ?orbit mode).
   */
  apply(camera: THREE.PerspectiveCamera, dt: number, time: number): void {
    this.trauma = Math.max(0, this.trauma - DECAY * dt);
    const s = this.trauma * this.trauma * this.scale;
    if (s <= 0) return;
    camera.translateX(wave(time, 0) * MAX_OFFSET * s);
    camera.translateY(wave(time, 1) * MAX_OFFSET * s);
    camera.rotateX(wave(time, 2) * MAX_ANGLE * s); // pitch
    camera.rotateY(wave(time, 3) * MAX_ANGLE * s); // yaw
    camera.rotateZ(wave(time, 4) * MAX_ANGLE * s); // roll
  }
}

/** Dev check (throws on failure): decay, clamp, bounds, no drift, scale = 0. */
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
  s.add(1); s.scale = 0;
  pose(); s.apply(cam, 1 / 60, 1);
  assert(cam.position.equals(home), 'scale 0 = no shake');
}
