import * as THREE from 'three/webgpu';

/** Vertical trunk (or rock) the knight can't walk through. */
export interface Collider { x: number; z: number; r: number }

export const tuning = {
  walk: 2.0, run: 5.0, sprint: 7.8, // m/s
  accel: 16, decel: 20, airAccel: 4, // m/s²
  turnRate: 14, // rad/s, facing catch-up
  jumpSpeed: 5.4, gravity: 19,
  rollSpeed: 8.5, rollTime: 0.6, rollCooldown: 0.15,
  radius: 0.38,
  maxSlope: 0.85, // |grad|, ~40°: steeper ground blocks uphill motion
};

export type MoveState = 'ground' | 'air' | 'roll';

const _wish = new THREE.Vector2();

/**
 * Kinematic knight: heightfield ground + circle colliders, fixed-step.
 * ponytail: no Rapier yet; nothing in M2 needs rigid bodies. Rapier lands with tree felling (M4).
 */
export class Controller {
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  /** facing yaw (rad), 0 = +z */
  yaw = 0;
  state: MoveState = 'ground';
  /** 0..1 progress through the current roll */
  rollT = 0;
  /** one-frame events for the animation layer */
  jumped = false; landed = false; rolled = false;

  private rollDir = new THREE.Vector2();
  private rollCool = 0;
  private grid = new Map<number, Collider[]>();
  private readonly cell = 4;

  constructor(
    private ground: (x: number, z: number) => number,
    colliders: Collider[],
    private bound: number,
  ) {
    for (const c of colliders) {
      const k = this.key(Math.floor(c.x / this.cell), Math.floor(c.z / this.cell));
      (this.grid.get(k) ?? this.grid.set(k, []).get(k)!).push(c);
    }
  }

  private key(i: number, j: number) { return (i + 512) * 1024 + (j + 512); }

  place(x: number, z: number) {
    this.pos.set(x, this.ground(x, z), z);
    this.vel.set(0, 0, 0);
    this.state = 'ground';
  }

  /** Horizontal speed, m/s. */
  get speed() { return Math.hypot(this.vel.x, this.vel.z); }

  /**
   * @param wish desired move direction in world XZ, length 0..1
   * @param faceYaw if set (first person), face this yaw instead of the move direction
   */
  step(dt: number, wish: THREE.Vector2, sprint: boolean, jump: boolean, roll: boolean, faceYaw: number | null) {
    const T = tuning;
    this.jumped = this.landed = this.rolled = false;
    this.rollCool = Math.max(0, this.rollCool - dt);

    // --- start a roll (grounded only), direction locked for its duration
    if (roll && this.state === 'ground' && this.rollCool === 0) {
      this.state = 'roll';
      this.rollT = 0;
      if (wish.lengthSq() > 0.01) this.rollDir.copy(wish).normalize();
      else this.rollDir.set(Math.sin(this.yaw), Math.cos(this.yaw));
      this.yaw = Math.atan2(this.rollDir.x, this.rollDir.y);
      this.rolled = true;
    }

    if (this.state === 'roll') {
      this.rollT += dt / T.rollTime;
      // authored curve: burst then ease out (displacement ~ 0.55 * rollSpeed * rollTime)
      const v = T.rollSpeed * Math.pow(1 - Math.min(this.rollT, 1), 0.7);
      this.vel.x = this.rollDir.x * v;
      this.vel.z = this.rollDir.y * v;
      if (this.rollT >= 1) { this.state = 'ground'; this.rollCool = T.rollCooldown; }
    } else {
      // --- accelerate toward the wished velocity
      const top = wish.lengthSq() > 0 ? (sprint ? T.sprint : T.run) * Math.min(1, wish.length()) : 0;
      _wish.copy(wish).setLength(top || 0);
      if (wish.lengthSq() === 0) _wish.set(0, 0);
      const a = this.state === 'air' ? T.airAccel : (top > 0 ? T.accel : T.decel);
      const dvx = _wish.x - this.vel.x, dvz = _wish.y - this.vel.z;
      const dv = Math.hypot(dvx, dvz), max = a * dt;
      const k = dv > max ? max / dv : 1;
      this.vel.x += dvx * k;
      this.vel.z += dvz * k;

      if (jump && this.state === 'ground') {
        this.vel.y = T.jumpSpeed;
        this.state = 'air';
        this.jumped = true;
      }
    }

    // --- facing: toward motion (third person) or the camera (first person)
    const target = faceYaw ?? (this.speed > 0.3 && this.state !== 'roll' ? Math.atan2(this.vel.x, this.vel.z) : this.yaw);
    let d = target - this.yaw;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    this.yaw += d * Math.min(1, T.turnRate * dt);

    // --- slope: steep ground refuses uphill motion
    const gx = (this.ground(this.pos.x + 0.5, this.pos.z) - this.ground(this.pos.x - 0.5, this.pos.z));
    const gz = (this.ground(this.pos.x, this.pos.z + 0.5) - this.ground(this.pos.x, this.pos.z - 0.5));
    const grad = Math.hypot(gx, gz);
    if (grad > T.maxSlope && this.state !== 'air') {
      const up = (this.vel.x * gx + this.vel.z * gz) / grad;
      if (up > 0) { this.vel.x -= (gx / grad) * up; this.vel.z -= (gz / grad) * up; }
    }

    // --- integrate
    this.pos.x += this.vel.x * dt;
    this.pos.z += this.vel.z * dt;
    this.collide();
    const b = this.bound;
    this.pos.x = THREE.MathUtils.clamp(this.pos.x, -b, b);
    this.pos.z = THREE.MathUtils.clamp(this.pos.z, -b, b);

    const gy = this.ground(this.pos.x, this.pos.z);
    if (this.state === 'air') {
      this.vel.y -= T.gravity * dt;
      this.pos.y += this.vel.y * dt;
      if (this.pos.y <= gy) { this.pos.y = gy; this.vel.y = 0; this.state = 'ground'; this.landed = true; }
    } else if (this.pos.y - gy > 0.35) {
      this.state = 'air'; // walked off a ledge
      this.vel.y = 0;
    } else {
      this.pos.y = gy; // stick to the slope
      this.vel.y = 0;
    }
  }

  private collide() {
    const R = tuning.radius;
    const ci = Math.floor(this.pos.x / this.cell), cj = Math.floor(this.pos.z / this.cell);
    for (let i = ci - 1; i <= ci + 1; i++) {
      for (let j = cj - 1; j <= cj + 1; j++) {
        for (const c of this.grid.get(this.key(i, j)) ?? []) {
          const dx = this.pos.x - c.x, dz = this.pos.z - c.z;
          const min = c.r + R, d2 = dx * dx + dz * dz;
          if (d2 >= min * min || d2 < 1e-8) continue;
          const d = Math.sqrt(d2), nx = dx / d, nz = dz / d;
          this.pos.x = c.x + nx * min;
          this.pos.z = c.z + nz * min;
          const into = this.vel.x * nx + this.vel.z * nz;
          if (into < 0) { this.vel.x -= nx * into; this.vel.z -= nz * into; } // slide along the trunk
        }
      }
    }
  }

  /** Ray (origin o, unit dir d, length len) vs trunk cylinders in XZ: distance to first hit or len. Used by the camera. */
  raycastTrunks(o: THREE.Vector3, d: THREE.Vector3, len: number, pad: number) {
    let best = len;
    const ex = o.x + d.x * len, ez = o.z + d.z * len;
    const i0 = Math.floor(Math.min(o.x, ex) / this.cell) - 1, i1 = Math.floor(Math.max(o.x, ex) / this.cell) + 1;
    const j0 = Math.floor(Math.min(o.z, ez) / this.cell) - 1, j1 = Math.floor(Math.max(o.z, ez) / this.cell) + 1;
    const a = d.x * d.x + d.z * d.z;
    if (a < 1e-8) return best;
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        for (const c of this.grid.get(this.key(i, j)) ?? []) {
          const fx = o.x - c.x, fz = o.z - c.z, r = c.r + pad;
          const b = fx * d.x + fz * d.z, cc = fx * fx + fz * fz - r * r;
          const disc = b * b - a * cc;
          if (disc < 0) continue;
          const t = (-b - Math.sqrt(disc)) / a;
          if (t > 0 && t < best) best = t;
        }
      }
    }
    return best;
  }
}
