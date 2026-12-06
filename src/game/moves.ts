/**
 * The knight's moveset (data) and the combo brain: input buffer, cancel windows, which string plays.
 * Pure (no three.js): the self-check runs under node:
 *   node -e "import('./src/game/moves.ts').then((m) => m.comboSelfCheck())"
 */

export type Req = 'light' | 'heavy' | 'kick';
/** how a move finds targets: swept blade, a cone in front (kicks), a radius (slams), the locked target (finisher), the aimed tree, nothing */
export type HitMode = 'blade' | 'cone' | 'aoe' | 'target' | 'chop' | 'none';

export interface MoveDef {
  /** ATTACKS key (combat.ts) and the 'swing' event's `attack` */
  name: string;
  clip: string;
  /** clip segment (s); `to` defaults to the clip end minus the junk loop-closure key */
  from?: number; to?: number;
  /** playback rate */
  ts?: number;
  hit: HitMode;
  /** m stepped toward the target by the arc's peak (moves without authored root motion) */
  lunge?: number;
  /** authored forward root motion (the -rm clips): stripped from the hips at load, driven through the controller */
  rm?: boolean;
  /** may play on the upper body while running: a moving slash instead of a dead stop */
  upper?: boolean;
  /** recovery clip when the string ends on this move (the combo window stays open while it plays) */
  rec?: string;
  /** side the blade rests on at the cancel window: picks the next opener so the chain flows */
  ends?: 'L' | 'R';
  /** s after the damaging arc before the next move may start */
  cancel?: number;
  /** s crossfade in / out (default the avatar's FADE) */
  fade?: number;
  /** 0, 1 light; 2 heavy / finisher (trees take a full chop) */
  step: number;
}

/** Arc times were measured from the blade tip speed of each clip (see findArc); the numbers here are only the authored segments. */
const DEFS = {
  a: { name: 'slash-a', clip: 'sword-regular-a', hit: 'blade', lunge: 0.75, upper: true, rec: 'sword-regular-a-rec', ends: 'L', step: 0 },
  b: { name: 'slash-b', clip: 'sword-regular-b', hit: 'blade', lunge: 0.85, upper: true, rec: 'sword-regular-b-rec', ends: 'R', step: 1 },
  c: { name: 'finisher-c', clip: 'sword-regular-c-rm', hit: 'blade', rm: true, upper: true, ends: 'L', cancel: 0.15, step: 2 },
  s1: { name: 'slash-fore', clip: 'one-hand-slash-combo', from: 0.1, to: 0.8, hit: 'blade', lunge: 0.6, upper: true, ends: 'L', step: 0 },
  s2: { name: 'slash-back', clip: 'one-hand-slash-combo', from: 0.8, hit: 'blade', lunge: 0.6, upper: true, ends: 'R', step: 1 },
  sa: { name: 'finisher-diag', clip: 'sword-attack-rm', hit: 'blade', rm: true, upper: true, ends: 'L', cancel: 0.25, step: 2 },
  thrust: { name: 'thrust', clip: 'spear-thrust', from: 0.1, ts: 1.15, hit: 'blade', lunge: 1.2, ends: 'R', cancel: 0.05, step: 1 },
  dash: { name: 'dash', clip: 'sword-dash-rm', hit: 'blade', rm: true, ends: 'R', cancel: 0.2, step: 1 },
  slam: { name: 'heavy-slam', clip: 'two-handed-overhead-slam', ts: 1.1, hit: 'blade', lunge: 0.5, ends: 'R', cancel: 0.2, step: 2 },
  sweep: { name: 'heavy-sweep', clip: 'two-handed-horizontal-swing', ts: 1.1, hit: 'blade', lunge: 0.45, ends: 'L', cancel: 0.2, step: 2 },
  pound: { name: 'ground-pound', clip: 'attack-ground-pound', to: 1.9, hit: 'aoe', cancel: 0.4, fade: 0.3, step: 2 },
  // the air part only raises the blade (hang), the landing part slams: AoE where the hands hit the ground
  plunge: { name: 'plunge-air', clip: 'sword-attack-air-vertical', from: 0.7, hit: 'none', step: 2 },
  plungeLand: { name: 'plunge', clip: 'jump-attack', from: 1.12, hit: 'aoe', cancel: 0.3, step: 2 },
  kick: { name: 'kick', clip: 'kick-front', ts: 1.1, hit: 'cone', lunge: 0.35, cancel: 0.1, step: 1 },
  spin: { name: 'spin-kick', clip: 'kick-spin', hit: 'cone', cancel: 0.15, step: 1 },
  exec: { name: 'execute', clip: 'dagger-stab', hit: 'target', lunge: 0.4, cancel: 0.2, step: 2 },
  chop: { name: 'chop', clip: 'chop-tree', hit: 'chop', lunge: 0.15, step: 0 },
} satisfies Record<string, MoveDef>;
export type MoveKey = keyof typeof DEFS;
export const MOVES: Record<MoveKey, MoveDef> = DEFS;

/**
 * Light strings. Each link starts on the side the previous one ended (R: forehand from the right, L: backhand from the
 * left), and openers alternate, so consecutive combos never look the same.
 */
export const STRINGS: Record<'alpha' | 'beta' | 'left1' | 'left2' | 'roll' | 'sprint', readonly MoveKey[]> = {
  alpha: ['a', 'b', 'c'],
  beta: ['s1', 's2', 'sa'],
  left1: ['b', 's1', 's2', 'c'], // opens on the left after a swing ended there
  left2: ['s2', 'a', 'b', 'sa'],
  roll: ['thrust', 's1', 's2', 'c'], // out of a roll: lunge thrust
  sprint: ['dash', 's1', 's2', 'sa'], // sprint attack: dash slash
};

export const BUFFER = 0.15; // s a press waits for a window before it is dropped
export const SIDE_MEMORY = 0.8; // s the last swing's resting side still picks the opener

/** where the current move is, as the avatar reports it each tick */
export type Phase =
  | 'idle' // free: anything starts now
  | 'windup' // before the damaging arc: a press is buffered BUFFER s
  | 'commit' // arc running: a press is kept until the cancel window
  | 'cancel' // the next move may start (also recoveries: the combo window)
  | 'busy'; // rolling, hurt, dead, plunging: a press is buffered BUFFER s

export interface Ctx {
  speed: number;
  /** sprinting flat out: light = dash slash */
  sprint: boolean;
  air: boolean;
  /** a roll ended moments ago: light = thrust */
  afterRoll: boolean;
  /** foes around (ground pound at 2+) */
  crowd: number;
  /** a staggered enemy in reach: light = finisher */
  execute: boolean;
  /** a tree in reach and in front: light (from neutral) = chop */
  chop: boolean;
}

export class Combo {
  /** the light string being played and the index of its current move (-1: none) */
  string: readonly MoveKey[] = STRINGS.alpha;
  idx = -1;
  last: MoveDef | null = null;
  private req: Req | null = null;
  private age = 0;
  private keep = false;
  private since = 99; // s since the body returned to neutral
  private kickT = 99; // s since the last kick
  private n = 0; // alternates openers and heavies

  press(r: Req, phase: Phase) {
    this.req = r; this.age = 0; this.keep = phase === 'commit';
  }

  /** the body went back to neutral (recovery done, move faded out, interrupted): the next light opens a new string */
  end() { this.idx = -1; this.since = 0; }

  /** drop a pending press (jump / roll / hurt / death cut the body off): it must not fire later as a phantom attack */
  clear() { this.req = null; this.keep = false; }

  /** call every tick after press(); returns the move to start now, or null */
  tick(dt: number, phase: Phase, c: Ctx): MoveDef | null {
    this.since += dt; this.kickT += dt;
    if (!this.req) return null;
    this.age += dt;
    if (phase === 'idle' || phase === 'cancel') {
      const r = this.req;
      this.req = null; this.keep = false;
      return this.pick(r, phase === 'cancel', c);
    }
    if (phase === 'busy') this.keep = false; // interrupted: a press held for the cancel window falls back to the buffer
    if (!this.keep && this.age > BUFFER) this.req = null;
    return null;
  }

  private pick(r: Req, chain: boolean, c: Ctx): MoveDef | null {
    let m: MoveDef | null = null, link = false;
    if (c.air) m = r === 'kick' ? null : MOVES.plunge;
    else if (r === 'kick') { m = (this.last === MOVES.kick && this.kickT < 1.5) || c.speed > 3 ? MOVES.spin : MOVES.kick; this.kickT = 0; }
    else if (r === 'heavy') m = c.crowd >= 2 ? MOVES.pound : chain && this.idx >= 0 ? MOVES.sweep : this.n++ % 2 ? MOVES.sweep : MOVES.slam;
    else if (c.execute) m = MOVES.exec;
    else if (c.chop && !chain) m = MOVES.chop;
    else if (chain && this.idx >= 0 && this.idx < this.string.length - 1) { m = MOVES[this.string[++this.idx]]; link = true; }
    else {
      const left = this.last?.ends === 'L' && (chain || this.since < SIDE_MEMORY);
      const k = this.n++ % 2;
      this.string = c.sprint ? STRINGS.sprint : c.afterRoll ? STRINGS.roll
        : left ? (k ? STRINGS.left2 : STRINGS.left1) : k ? STRINGS.beta : STRINGS.alpha;
      this.idx = 0; m = MOVES[this.string[0]]; link = true;
    }
    if (!link) this.idx = -1; // heavies, kicks, finishers, chops break the string
    if (m) this.last = m;
    return m;
  }
}

/** clip-time window where a point moves fast (the damaging arc) and its peak */
export interface Arc { t0: number; t1: number; peak: number }

/**
 * Damaging window from positions sampled at 60 Hz from clip time `from`: where the point moves faster than 40% of its
 * peak speed, contiguous around the peak. `low`: from the first sample within 5 cm of the lowest instead (slams: when the hands hit the ground).
 */
export function findArc(pts: readonly { x: number; y: number; z: number }[], from: number, low = false): Arc {
  if (low) {
    const minY = Math.min(...pts.map((p) => p.y)), i = pts.findIndex((p) => p.y <= minY + 0.05);
    return { t0: from + Math.max(0, i - 2) / 60, t1: from + (i + 6) / 60, peak: from + i / 60 };
  }
  const sp = pts.slice(1).map((p, k) => Math.hypot(p.x - pts[k].x, p.y - pts[k].y, p.z - pts[k].z) * 60);
  const peakI = sp.indexOf(Math.max(...sp)), thr = sp[peakI] * 0.4;
  let i0 = peakI, i1 = peakI;
  while (i0 > 0 && sp[i0 - 1] > thr) i0--;
  while (i1 < sp.length - 1 && sp[i1 + 1] > thr) i1++;
  return { t0: from + Math.max(0, i0 - 1) / 60, t1: from + (i1 + 2) / 60, peak: from + peakI / 60 };
}

/** Dev check (throws on failure): buffer expiry, commit hold, cancel chaining, string choice, heavies, kicks, context moves. */
export function comboSelfCheck(): void {
  const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(`comboSelfCheck: ${msg}`); };
  const c: Ctx = { speed: 0, sprint: false, air: false, afterRoll: false, crowd: 0, execute: false, chop: false };
  const dt = 1 / 60;
  const k = new Combo();
  const press = (r: Req, ph: Phase) => { k.press(r, ph); return k.tick(dt, ph, c); };

  assert(press('light', 'idle') === MOVES.a, 'idle light opens alpha with A');
  // early press in the windup: buffered BUFFER s, then dropped
  assert(press('light', 'windup') === null, 'windup press waits');
  for (let t = 0; t < BUFFER + 0.05; t += dt) k.tick(dt, 'windup', c);
  assert(k.tick(dt, 'cancel', c) === null, 'windup press expired after BUFFER');
  // a press once the blade commits is kept until the cancel window, however long the arc
  assert(press('light', 'commit') === null, 'commit press waits');
  for (let t = 0; t < 0.5; t += dt) assert(k.tick(dt, 'commit', c) === null, 'no move during the arc');
  assert(k.tick(dt, 'cancel', c) === MOVES.b, 'held press chains A -> B at the cancel window');
  assert(press('light', 'cancel') === MOVES.c, 'B -> C');
  // C rests on the left: the next string opens on the left, then they alternate
  const o1 = press('light', 'cancel');
  assert(o1 === MOVES.b || o1 === MOVES.s2, 'after C the opener starts on the left');
  k.end();
  for (let t = 0; t < SIDE_MEMORY + 0.1; t += dt) k.tick(dt, 'idle', c);
  const o2 = press('light', 'idle');
  k.end();
  for (let t = 0; t < SIDE_MEMORY + 0.1; t += dt) k.tick(dt, 'idle', c);
  const o3 = press('light', 'idle');
  assert((o2 === MOVES.a && o3 === MOVES.s1) || (o2 === MOVES.s1 && o3 === MOVES.a), 'standing openers alternate A / S1');
  // recovery = combo window: chaining continues the string
  assert(press('light', 'cancel') === MOVES[k.string[1]], 'press during recovery continues the string');
  // interruption: a commit press does not survive a roll
  k.end();
  press('light', 'commit');
  for (let t = 0; t < BUFFER + 0.05; t += dt) k.tick(dt, 'busy', c);
  assert(k.tick(dt, 'idle', c) === null, 'held press dropped by an interruption');
  // heavies: chained after a light = sweep; neutral alternates slam / sweep; crowd = ground pound
  k.end();
  press('light', 'idle');
  assert(press('heavy', 'cancel') === MOVES.sweep && k.idx === -1, 'light -> heavy = sweep, string broken');
  const h1 = press('heavy', 'idle'), h2 = press('heavy', 'idle');
  assert(h1 !== h2 && [MOVES.slam, MOVES.sweep].includes(h1!) && [MOVES.slam, MOVES.sweep].includes(h2!), 'neutral heavies alternate');
  c.crowd = 3; assert(press('heavy', 'idle') === MOVES.pound, 'crowded heavy = ground pound'); c.crowd = 0;
  // kicks: front, then a spin if kicked again soon
  assert(press('kick', 'idle') === MOVES.kick && press('kick', 'cancel') === MOVES.spin, 'kick then spin kick');
  // context
  c.air = true; assert(press('light', 'idle') === MOVES.plunge && press('kick', 'idle') === null, 'air: plunge, no kick'); c.air = false;
  c.execute = true; assert(press('light', 'idle') === MOVES.exec && k.idx === -1, 'staggered foe: finisher'); c.execute = false;
  k.end();
  c.afterRoll = true; assert(press('light', 'idle') === MOVES.thrust, 'out of a roll: thrust'); c.afterRoll = false;
  k.end();
  c.sprint = true; assert(press('light', 'idle') === MOVES.dash, 'sprinting: dash slash'); c.sprint = false;
  c.chop = true; k.end(); assert(press('light', 'idle') === MOVES.chop, 'tree in reach: chop');
  assert(press('light', 'cancel') !== MOVES.chop, 'chop never chains'); c.chop = false;
  // every string link starts on the side the previous move rests on
  const starts = (m: MoveDef) => (m === MOVES.b || m === MOVES.s2 ? 'L' : 'R');
  for (const s of Object.values(STRINGS)) for (let i = 1; i < s.length; i++) assert(starts(MOVES[s[i]]) === MOVES[s[i - 1]].ends, `side flow ${s.join('-')}`);
  // findArc
  const pts = Array.from({ length: 30 }, (_, i) => ({ x: i < 10 ? 0 : i < 15 ? (i - 10) * 0.2 : 1, y: 1 - Math.abs(i - 20) * 0.01, z: 0 }));
  const a = findArc(pts, 0.5);
  assert(a.t0 >= 0.5 + 8 / 60 && a.t1 <= 0.5 + 17 / 60 && a.peak > a.t0 && a.peak < a.t1, 'findArc brackets the fast part');
  assert(findArc(pts, 0, true).peak === 0, 'findArc low: the lowest sample');
}
