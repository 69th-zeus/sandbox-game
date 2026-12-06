import * as THREE from 'three/webgpu';
import type { Strike } from './avatar';
import type { Surface } from './events';

export type TargetKind = 'tree' | 'dummy' | 'prop' | 'creature' | 'enemy';
export type FxKind = 'chips' | 'sparks' | 'dust' | 'needles' | 'blood' | 'feathers';

/** Something the blade can hit: a vertical cylinder (base y0, top y1, radius r) in world space. */
export interface Target {
  kind: TargetKind;
  x: number; z: number; y0: number; y1: number; r: number;
  alive(): boolean;
  /** apply the hit (the target may raise h.heavy / h.hitstop, e.g. the blow that fells a tree) */
  hit(h: Hit): void;
  /** particles a blade hit throws */
  fx: FxKind;
  /** what the blade bites into (sound + hit FX); default by kind: tree / prop / dummy wood, enemy / creature flesh */
  surface?: Surface;
}

/** One landed blow, with the juice the integrator applies (hit-stop, shake, impact frame, particles). */
export interface Hit {
  target: Target;
  point: THREE.Vector3;
  /** horizontal unit direction of the blade's travel at contact */
  dir: THREE.Vector3;
  strike: Strike;
  damage: number;
  heavy: boolean;
  hitstop: number;
  shake: number;
  /** 0 light .. 1 heaviest finisher: drives poise damage, knockback and FX scale (default heavy ? 1 : 0.4) */
  weight?: number;
  /** horizontal push on the target along dir, m/s (default 0) */
  knockback?: number;
}

/** attack table: combo steps A, B, C (finisher), then the chop. Hit-stop s, shake trauma, damage. */
export const ATTACKS = [
  { damage: 10, hitstop: 0.055, shake: 0.22, heavy: false },
  { damage: 12, hitstop: 0.065, shake: 0.28, heavy: false },
  { damage: 24, hitstop: 0.11, shake: 0.5, heavy: true },
  { damage: 1, hitstop: 0.075, shake: 0.32, heavy: false },
];

const CELL = 4;
const _h0 = new THREE.Vector3(), _t0 = new THREE.Vector3(), _h1 = new THREE.Vector3(), _t1 = new THREE.Vector3();
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _p = new THREE.Vector3();

/**
 * Swept-blade hit detection (PLAN §8): the hilt→tip segment between last frame and this one is sampled
 * (blade points x sub-steps by swept angle) against target cylinders near the knight. Each target is hit at
 * most once per strike id. Chops are assisted: they land on the aimed tree at the start of the active arc.
 */
export class Combat {
  private grid = new Map<number, Target[]>();
  private prevHilt = new THREE.Vector3();
  private prevTip = new THREE.Vector3();
  private hasPrev = false;
  private hitIds = new Map<Target, number>();
  /** tree the current chop is aimed at (set by the integrator when the chop starts) */
  chopTarget: Target | null = null;

  /** targets that move (enemies, animals): scanned every query instead of living in the static grid */
  private movers = new Set<Target>();

  private key(i: number, j: number) { return (i + 512) * 1024 + (j + 512); }
  /** a moving target: keep its x / z (/ y0, y1) current yourself; remove() it when it goes away */
  addMover(t: Target) { this.movers.add(t); }
  add(t: Target) {
    const k = this.key(Math.floor(t.x / CELL), Math.floor(t.z / CELL));
    (this.grid.get(k) ?? this.grid.set(k, []).get(k)!).push(t);
  }
  remove(t: Target) {
    this.movers.delete(t);
    const cell = this.grid.get(this.key(Math.floor(t.x / CELL), Math.floor(t.z / CELL)));
    const i = cell?.indexOf(t) ?? -1;
    if (i >= 0) cell!.splice(i, 1);
    this.hitIds.delete(t);
    if (this.chopTarget === t) this.chopTarget = null;
  }
  clear() { this.grid.clear(); this.movers.clear(); this.hitIds.clear(); this.chopTarget = null; }

  /** live targets within `range` of (x, z) */
  near(x: number, z: number, range: number, out: Target[] = []) {
    out.length = 0;
    const c = Math.ceil(range / CELL), ci = Math.floor(x / CELL), cj = Math.floor(z / CELL);
    for (let i = ci - c; i <= ci + c; i++) for (let j = cj - c; j <= cj + c; j++) {
      for (const t of this.grid.get(this.key(i, j)) ?? []) if (t.alive() && Math.hypot(t.x - x, t.z - z) - t.r < range) out.push(t);
    }
    for (const t of this.movers) if (t.alive() && Math.hypot(t.x - x, t.z - z) - t.r < range) out.push(t);
    return out;
  }

  /** closest live target in front: within `range` (surface distance) and `cone` rad of `yaw`; for aim and chop */
  aim(pos: THREE.Vector3, yaw: number, range: number, cone: number, kind?: TargetKind) {
    let best: Target | null = null, bd = Infinity;
    for (const t of this.near(pos.x, pos.z, range)) {
      if (kind && t.kind !== kind) continue;
      const dx = t.x - pos.x, dz = t.z - pos.z, d = Math.hypot(dx, dz) - t.r;
      let da = Math.atan2(dx, dz) - yaw;
      da = Math.atan2(Math.sin(da), Math.cos(da));
      if (Math.abs(da) < cone && d < bd) { bd = d; best = t; }
    }
    return best;
  }

  /**
   * Call once per rendered frame after the avatar updated. Returns the hits landed this frame.
   * @param knight the knight's feet (for the chop contact point and the candidate search)
   */
  update(strike: Strike | null, hilt: THREE.Vector3, tip: THREE.Vector3, knight: THREE.Vector3): Hit[] {
    const hits: Hit[] = [];
    if (!strike || !strike.active) {
      this.prevHilt.copy(hilt); this.prevTip.copy(tip); this.hasPrev = true;
      return hits;
    }
    const n = strike.kind === 'chop' ? 3 : strike.step;
    const atk = ATTACKS[n];
    const land = (t: Target, point: THREE.Vector3, dir: THREE.Vector3) => {
      if (this.hitIds.get(t) === strike.id) return;
      this.hitIds.set(t, strike.id);
      const h: Hit = { target: t, point: point.clone(), dir: dir.clone(), strike, damage: atk.damage, heavy: atk.heavy, hitstop: atk.hitstop, shake: atk.shake };
      t.hit(h);
      hits.push(h);
    };

    if (strike.kind === 'chop') {
      const t = this.chopTarget;
      if (t && t.alive()) {
        _a.set(t.x - knight.x, 0, t.z - knight.z).normalize();
        _p.set(t.x, Math.min(t.y1, knight.y + 1.0), t.z).addScaledVector(_a, -t.r);
        _b.set(-_a.z, 0, _a.x); // the axe bites across the trunk
        land(t, _p, _b);
      }
      this.prevHilt.copy(hilt); this.prevTip.copy(tip);
      return hits;
    }

    if (!this.hasPrev) { this.prevHilt.copy(hilt); this.prevTip.copy(tip); this.hasPrev = true; }
    // sub-steps: one per ~8 degrees the tip swept around the hilt, so fast arcs don't tunnel
    _a.subVectors(this.prevTip, this.prevHilt).normalize();
    _b.subVectors(tip, hilt).normalize();
    const sub = Math.min(12, 1 + Math.ceil(Math.acos(THREE.MathUtils.clamp(_a.dot(_b), -1, 1)) / 0.14));
    const cands = this.near(knight.x, knight.z, 3.2);
    if (cands.length) {
      for (let s = 1; s <= sub; s++) {
        const f = s / sub;
        _h1.lerpVectors(this.prevHilt, hilt, f); _t1.lerpVectors(this.prevTip, tip, f);
        _h0.lerpVectors(this.prevHilt, hilt, (s - 1) / sub); _t0.lerpVectors(this.prevTip, tip, (s - 1) / sub);
        for (let k = 0; k <= 6; k++) {
          const u = k / 6;
          _p.lerpVectors(_h1, _t1, u);
          for (const t of cands) {
            if (this.hitIds.get(t) === strike.id) continue;
            if (_p.y < t.y0 || _p.y > t.y1 || Math.hypot(_p.x - t.x, _p.z - t.z) > t.r + 0.06) continue;
            // travel direction of this blade point between sub-steps
            _a.lerpVectors(_h0, _t0, u);
            const dir = _b.subVectors(_p, _a).setY(0);
            if (dir.lengthSq() < 1e-8) dir.set(t.x - knight.x, 0, t.z - knight.z);
            land(t, _p, dir.normalize());
          }
        }
      }
    }
    this.prevHilt.copy(hilt); this.prevTip.copy(tip);
    return hits;
  }
}
