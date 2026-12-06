import * as THREE from 'three/webgpu';
import type { Character } from '../physics/physics';
import { bus } from './events';

/** Vertical trunk (or rock) the knight can't walk through: becomes a static Jolt cylinder of height h (default 6 m). */
export interface Collider { x: number; z: number; r: number; h?: number }

export const tuning = {
  walk: 2.0, run: 5.0, sprint: 7.8, // m/s
  accel: 16, decel: 20, airAccel: 4, // m/s²
  turnRate: 14, attackTurnRate: 22, // rad/s, facing catch-up
  jumpSpeed: 5.4, gravity: 19,
  rollSpeed: 8.5, rollTime: 0.6, rollCooldown: 0.15,
  radius: 0.38, height: 1.8,
  coyote: 0.12, // s of lost ground before counting as airborne (bumps, step-downs)
};

export type MoveState = 'ground' | 'air' | 'roll';

const _wish = new THREE.Vector2();

/** What an attack asks of the controller this step (see Avatar.drive). */
export interface DriveInput {
  scale: number; push: number;
  /** airborne vertical velocity override (plunge hang / dive), null = gravity */
  vy?: number | null;
}

/**
 * The knight's movement model (accel, sprint, roll, jump) on top of a Jolt CharacterVirtual,
 * which resolves slopes, steps, walls, props and pushes loose bodies. Fixed-step.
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
  private airTime = 0;

  constructor(private ch: Character) {}

  place(x: number, y: number, z: number) {
    this.pos.set(x, y, z);
    this.vel.set(0, 0, 0);
    this.state = 'ground';
    this.ch.teleport(this.pos);
  }

  /** knockback: add a horizontal velocity kick (decays through the normal decel) */
  shove(x: number, z: number) { if (this.state !== 'roll') { this.vel.x += x; this.vel.z += z; } }

  /** Horizontal speed, m/s. */
  get speed() { return Math.hypot(this.vel.x, this.vel.z); }

  /**
   * @param wish desired move direction in world XZ, length 0..1
   * @param faceYaw if set (first person, attack aim), face this yaw instead of the move direction
   * @param drive the current attack's root motion: speed scale and forward lunge (m/s)
   */
  step(dt: number, wish: THREE.Vector2, sprint: boolean, jump: boolean, roll: boolean, faceYaw: number | null, drive: DriveInput = { scale: 1, push: 0 }) {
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
      bus.emit('roll', { pos: this.pos });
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
      const top = wish.lengthSq() > 0 ? (sprint ? T.sprint : T.run) * Math.min(1, wish.length()) * drive.scale : 0;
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
        bus.emit('jump', { pos: this.pos });
      }
    }

    // --- facing: toward motion (third person) or the camera (first person)
    const target = faceYaw ?? (this.speed > 0.3 && this.state !== 'roll' ? Math.atan2(this.vel.x, this.vel.z) : this.yaw);
    let d = target - this.yaw;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    this.yaw += d * Math.min(1, (faceYaw !== null && drive.scale < 1 ? T.attackTurnRate : T.turnRate) * dt);

    // --- move through Jolt: gravity is ours, collision/slopes/steps are the character's
    if (this.state === 'air' || this.airTime > 0) this.vel.y -= T.gravity * dt;
    else if (!this.jumped) this.vel.y = 0;
    if (drive.vy != null && this.state === 'air') this.vel.y = drive.vy;
    const lungeX = drive.push > 0 ? Math.sin(this.yaw) * drive.push : 0, lungeZ = drive.push > 0 ? Math.cos(this.yaw) * drive.push : 0;
    this.vel.x += lungeX; this.vel.z += lungeZ;
    const vyIn = this.vel.y; // Jolt writes back a ground-projected velocity: remember the fall speed
    this.ch.move(dt, this.vel, this.pos);
    this.vel.x -= lungeX; this.vel.z -= lungeZ; // the lunge is per-step root motion, not momentum

    const grounded = this.ch.onGround;
    if (this.state === 'air') {
      if (grounded && this.vel.y <= 0) {
        bus.emit('land', { pos: this.pos, hard: vyIn < -9 });
        this.state = 'ground'; this.vel.y = 0; this.landed = true; this.airTime = 0;
      }
    } else if (!grounded) {
      this.airTime += dt; // coyote time: bumps and step-downs don't count as a fall
      if (this.airTime > T.coyote && this.state === 'ground') this.state = 'air';
    } else this.airTime = 0;
  }
}
