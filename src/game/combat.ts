import * as THREE from 'three/webgpu';
import type { Strike } from './avatar';
import { bus, type Surface } from './events';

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
  /** open to a finisher: a light attack in reach plays the execution (enemies set it while staggered) */
  staggered?: boolean;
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
  /** 0 light .. 1 heaviest finisher: drives knockback and FX scale (poise damage is its own column) (default heavy ? 1 : 0.4) */
  weight?: number;
  /** horizontal push on the target along dir, m/s (default 0) */
  knockback?: number;
  /** stagger build-up this blow deals (kicks are high: little damage, big stagger) */
  poise?: number;
}

/** One attack's weight and juice. hitstop s, shake trauma 0..1, knockback m/s, reach m (cone / aoe), cone half-angle rad. */
export interface Attack {
  damage: number; weight: number; knockback: number; hitstop: number; shake: number; poise: number;
  heavy?: boolean; reach?: number; cone?: number;
}

/** Keyed by MoveDef.name (moves.ts). Lights are snappy (40-65 ms), heavies hang (110-140 ms), kicks shove.
 * poise is on the ENEMIES scale (troll 70, bear 45, undead 22, spider 12): a kick breaks the small ones, chips the big ones. */
export const ATTACKS: Record<string, Attack> = {
  'slash-a': { damage: 10, weight: 0.3, knockback: 1.5, hitstop: 0.045, shake: 0.18, poise: 10 },
  'slash-b': { damage: 11, weight: 0.35, knockback: 1.8, hitstop: 0.05, shake: 0.2, poise: 12 },
  'slash-fore': { damage: 10, weight: 0.3, knockback: 1.6, hitstop: 0.042, shake: 0.17, poise: 10 },
  'slash-back': { damage: 12, weight: 0.4, knockback: 2.2, hitstop: 0.058, shake: 0.22, poise: 14 },
  thrust: { damage: 15, weight: 0.5, knockback: 3.5, hitstop: 0.065, shake: 0.26, poise: 18 },
  dash: { damage: 18, weight: 0.6, knockback: 4.5, hitstop: 0.08, shake: 0.38, poise: 24 },
  'finisher-c': { damage: 24, weight: 0.75, knockback: 5.5, hitstop: 0.11, shake: 0.5, poise: 28, heavy: true },
  'finisher-diag': { damage: 26, weight: 0.8, knockback: 6, hitstop: 0.12, shake: 0.55, poise: 30, heavy: true },
  'heavy-slam': { damage: 34, weight: 0.95, knockback: 6.5, hitstop: 0.14, shake: 0.75, poise: 40, heavy: true },
  'heavy-sweep': { damage: 28, weight: 0.85, knockback: 7.5, hitstop: 0.12, shake: 0.6, poise: 34, heavy: true },
  'ground-pound': { damage: 22, weight: 0.9, knockback: 9, hitstop: 0.13, shake: 0.85, poise: 36, heavy: true, reach: 3.2 },
  plunge: { damage: 26, weight: 0.9, knockback: 7, hitstop: 0.12, shake: 0.8, poise: 36, heavy: true, reach: 2.6 },
  kick: { damage: 4, weight: 0.55, knockback: 9, hitstop: 0.07, shake: 0.3, poise: 30, reach: 1.7, cone: 0.9 },
  'spin-kick': { damage: 6, weight: 0.65, knockback: 11, hitstop: 0.07, shake: 0.35, poise: 38, reach: 2.0, cone: 1.6 },
  execute: { damage: 999, weight: 1, knockback: 2, hitstop: 0.14, shake: 0.6, poise: 100, heavy: true },
  chop: { damage: 1, weight: 0.4, knockback: 0, hitstop: 0.075, shake: 0.32, poise: 0 },
};

const surfaceOf = (t: Target): Surface => t.surface ?? (t.kind === 'enemy' || t.kind === 'creature' ? 'flesh' : 'wood');

const CELL = 4;
const _h0 = new THREE.Vector3(), _t0 = new THREE.Vector3(), _h1 = new THREE.Vector3(), _t1 = new THREE.Vector3();
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _p = new THREE.Vector3();

/**
 * Swept-blade hit detection (PLAN §8): the hilt→tip segment between last frame and this one is sampled
 * (blade points x sub-steps by swept angle) against target cylinders near the knight. Each target is hit at
 * most once per strike id. Chops and finishers are assisted: they land on the aimed target at the start of the
 * active arc. Kicks hit a cone in front, slams everything in a radius (not trees).
 */
export class Combat {
  private grid = new Map<number, Target[]>();
  private prevHilt = new THREE.Vector3();
  private prevTip = new THREE.Vector3();
  private hasPrev = false;
  private hitIds = new Map<Target, number>();
  private out: Hit[] = [];
  private cands: Target[] = [];
  private aimBuf: Target[] = [];
  /** tree the current chop / enemy the current finisher is aimed at (set by the integrator when it starts) */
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
    const k = this.key(Math.floor(t.x / CELL), Math.floor(t.z / CELL)), cell = this.grid.get(k);
    const i = cell?.indexOf(t) ?? -1;
    if (i >= 0) { cell!.splice(i, 1); if (!cell!.length) this.grid.delete(k); }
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

  /** closest live target in front: within `range` (surface distance) and `cone` rad of `yaw`; for aim, lock-on and chop */
  aim(pos: THREE.Vector3, yaw: number, range: number, cone: number, kind?: TargetKind | ((t: Target) => boolean)) {
    let best: Target | null = null, bd = Infinity;
    for (const t of this.near(pos.x, pos.z, range, this.aimBuf)) {
      if (kind && (typeof kind === 'function' ? !kind(t) : t.kind !== kind)) continue;
      const dx = t.x - pos.x, dz = t.z - pos.z, d = Math.hypot(dx, dz) - t.r;
      let da = Math.atan2(dx, dz) - yaw;
      da = Math.atan2(Math.sin(da), Math.cos(da));
      if (Math.abs(da) < cone && d < bd) { bd = d; best = t; }
    }
    return best;
  }

  private land(t: Target, point: THREE.Vector3, dir: THREE.Vector3, strike: Strike, atk: Attack, hits: Hit[]) {
    if (this.hitIds.get(t) === strike.id) return;
    this.hitIds.set(t, strike.id);
    // a deterministic +-8% per swing on the freeze, so a string of identical blows never locks up identically
    const jitter = 0.92 + 0.16 * ((strike.id * 0.618034) % 1);
    const h: Hit = {
      target: t, point: point.clone(), dir: dir.clone(), strike, damage: atk.damage, heavy: !!atk.heavy,
      hitstop: atk.hitstop * jitter, shake: atk.shake, weight: atk.weight, knockback: atk.knockback, poise: atk.poise,
    };
    t.hit(h);
    const kill = !t.alive();
    if (kill && t.kind !== 'tree') h.hitstop += 0.035; // the killing blow lands a beat longer (a felled tree sets its own)
    bus.emit('hit', { by: 'player', kind: t.kind, point: h.point, dir: h.dir, surface: surfaceOf(t), weight: h.weight!, kill });
    hits.push(h);
  }

  /**
   * Call once per rendered frame after the avatar updated. Returns the hits landed this frame (array reused).
   * @param knight the knight's feet (for the assisted contact points and the candidate search)
   * @param yaw the knight's facing (kick cones, slam centre)
   */
  update(strike: Strike | null, hilt: THREE.Vector3, tip: THREE.Vector3, knight: THREE.Vector3, yaw = 0): Hit[] {
    const hits = this.out;
    hits.length = 0;
    if (!strike || !strike.active) {
      this.prevHilt.copy(hilt); this.prevTip.copy(tip); this.hasPrev = true;
      return hits;
    }
    const atk = ATTACKS[strike.attack] ?? ATTACKS['slash-a'];

    if (strike.hit === 'chop' || strike.hit === 'target') {
      const t = this.chopTarget;
      if (t && t.alive()) {
        _a.set(t.x - knight.x, 0, t.z - knight.z).normalize();
        if (strike.hit === 'chop') {
          _p.set(t.x, Math.min(t.y1, knight.y + 1.0), t.z).addScaledVector(_a, -t.r);
          _b.set(-_a.z, 0, _a.x); // the axe bites across the trunk
        } else {
          _p.set(t.x, t.y0 + (t.y1 - t.y0) * 0.6, t.z).addScaledVector(_a, -t.r);
          _b.copy(_a); // the stab drives in
        }
        this.land(t, _p, _b, strike, atk, hits);
      }
    } else if (strike.hit === 'cone' || strike.hit === 'aoe') {
      const fx = Math.sin(yaw), fz = Math.cos(yaw), aoe = strike.hit === 'aoe';
      const cx = knight.x + (aoe ? fx * 0.7 : 0), cz = knight.z + (aoe ? fz * 0.7 : 0);
      for (const t of this.near(cx, cz, atk.reach ?? 1.6, this.cands)) {
        if (t.kind === 'tree' || this.hitIds.get(t) === strike.id) continue;
        const dx = t.x - cx, dz = t.z - cz, d = Math.hypot(dx, dz) || 1e-6;
        if (!aoe && (dx * fx + dz * fz) / d < Math.cos(atk.cone ?? 1)) continue;
        _a.set(dx / d, 0, dz / d); // outward from the boot / the impact
        _p.set(t.x, THREE.MathUtils.clamp(knight.y + (aoe ? 0.4 : 1.0), t.y0, t.y1), t.z).addScaledVector(_a, -t.r);
        this.land(t, _p, _a, strike, atk, hits);
      }
    } else {
      if (!this.hasPrev) { this.prevHilt.copy(hilt); this.prevTip.copy(tip); this.hasPrev = true; }
      // sub-steps: one per ~8 degrees the tip swept around the hilt, so fast arcs don't tunnel
      _a.subVectors(this.prevTip, this.prevHilt).normalize();
      _b.subVectors(tip, hilt).normalize();
      const sub = Math.min(12, 1 + Math.ceil(Math.acos(THREE.MathUtils.clamp(_a.dot(_b), -1, 1)) / 0.14));
      const cands = this.near(knight.x, knight.z, 3.2, this.cands);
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
              this.land(t, _p, dir.normalize(), strike, atk, hits);
            }
          }
        }
      }
    }
    this.prevHilt.copy(hilt); this.prevTip.copy(tip);
    return hits;
  }
}
