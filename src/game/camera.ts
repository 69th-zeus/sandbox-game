import * as THREE from 'three/webgpu';

export type ViewMode = 'third' | 'first';

export const camTuning = {
  sensitivity: 0.0022, // rad per mouse px
  distance: 4.2, // spring-arm length (m)
  shoulder: 0.55, // over-the-shoulder offset to the right (m)
  pivotHeight: 1.55, // orbit pivot above the feet (m)
  eyeHeight: 1.66, // first-person eye above the feet (m), used when there is no head bone
  pad: 0.3, // keep the lens this far from trunks and ground
  fov: 55, sprintFov: 61,
};

const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _pivot = new THREE.Vector3();
const _dir = new THREE.Vector3();

/**
 * Third person: spring arm with shoulder offset, pulled in by trunks and terrain.
 * First person: camera on the head, same yaw/pitch. `V` toggles (handled by the caller).
 */
export class CameraRig {
  mode: ViewMode = 'third';
  /** look yaw (rad, 0 = +z) and pitch (rad, + = up) */
  yaw = 0;
  pitch = -0.18;
  private arm = camTuning.distance;
  private fov = camTuning.fov;

  constructor(
    readonly camera: THREE.PerspectiveCamera,
    private ground: (x: number, z: number) => number,
    private trunks: (o: THREE.Vector3, d: THREE.Vector3, len: number, pad: number) => number,
  ) {}

  look(dx: number, dy: number) {
    const s = camTuning.sensitivity;
    this.yaw -= dx * s;
    this.pitch = THREE.MathUtils.clamp(this.pitch - dy * s, this.mode === 'first' ? -1.45 : -1.1, this.mode === 'first' ? 1.45 : 0.75);
  }

  /** Camera-relative move: (strafe, forward) -> world XZ. */
  moveDir(x: number, y: number, out: THREE.Vector2) {
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    out.set(fx * y - fz * x, fz * y + fx * x);
    if (out.lengthSq() > 1) out.normalize();
    return out;
  }

  /**
   * @param feet knight feet position
   * @param head world head position for first person (falls back to feet + eyeHeight)
   */
  update(dt: number, feet: THREE.Vector3, head: THREE.Vector3 | null, sprinting: boolean) {
    const cam = this.camera;
    const cp = Math.cos(this.pitch);
    _f.set(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp); // look direction
    _r.set(-Math.cos(this.yaw), 0, Math.sin(this.yaw)); // camera right

    this.fov = THREE.MathUtils.damp(this.fov, sprinting ? camTuning.sprintFov : camTuning.fov, 6, dt);
    if (Math.abs(cam.fov - this.fov) > 0.01) { cam.fov = this.fov; cam.updateProjectionMatrix(); }

    if (this.mode === 'first') {
      if (head) cam.position.copy(head); else cam.position.copy(feet).setY(feet.y + camTuning.eyeHeight);
      cam.near = 0.05;
      cam.lookAt(_pivot.copy(cam.position).add(_f));
      cam.updateProjectionMatrix();
      return;
    }

    cam.near = 0.1;
    _pivot.copy(feet).setY(feet.y + camTuning.pivotHeight).addScaledVector(_r, camTuning.shoulder);
    // spring arm: shortest of trunk hit and terrain hit along the arm
    _dir.copy(_f).negate();
    let want = this.trunks(_pivot, _dir, camTuning.distance, camTuning.pad);
    for (let t = 0.5; t <= want; t += 0.25) {
      const x = _pivot.x + _dir.x * t, y = _pivot.y + _dir.y * t, z = _pivot.z + _dir.z * t;
      if (y < this.ground(x, z) + camTuning.pad) { want = Math.max(0.4, t - 0.25); break; }
    }
    // pull in instantly, ease back out (no popping through trunks, no jitter)
    this.arm = want < this.arm ? want : THREE.MathUtils.damp(this.arm, want, 4, dt);
    cam.position.copy(_pivot).addScaledVector(_dir, this.arm);
    const floor = this.ground(cam.position.x, cam.position.z) + camTuning.pad;
    if (cam.position.y < floor) cam.position.y = floor;
    cam.lookAt(_pivot.addScaledVector(_f, 8));
    cam.updateProjectionMatrix();
  }
}
