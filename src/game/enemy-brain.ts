// M5 enemies: balance table + the pure per-enemy brain (no scene, no three.js: see enemiesSelfCheck).
// The runtime (enemies.ts) owns models, animation, events and the knight; it feeds positions in and reads states out.

/** One attack. Times are clip seconds (the clip plays at `ts`): wind-up = [0, t0), active = [t0, t1), recover = [t1, end). */
export interface AttackDef {
  clip: string; ts: number;
  t0: number; t1: number; end: number;
  /** m, enemy centre to the knight's feet, at which the blow connects */
  reach: number;
  /** m, distance band the attack is started from (default [0, reach * 0.85]); the charge starts far and lunges in */
  start?: [number, number];
  /** rad, half-angle in front the blow covers */
  cone: number;
  damage: number; heavy: boolean;
  /** m/s forward from just before t0 to t1 (the step-in) */
  lunge: number;
}
export interface EnemyDef {
  hp: number;
  /** poise points; a hit takes its ATTACKS poise (combat.ts, same scale as weight * POISE_PER_WEIGHT: light ~10, kick 30, slam 40). 0 = staggered */
  poise: number;
  /** s of stagger when poise breaks (x0.8..1.2 by the hit's weight; a parry x2.2) */
  stagger: number;
  /** knockback divisor */
  mass: number;
  /** m, body radius: separation, trunks, the knight (long bodies: about half their length) */
  radius: number;
  walk: number; run: number; turn: number; // m/s, m/s, rad/s
  /** m: notice the knight within; give up beyond */
  notice: number; lose: number;
  /** s of alert (roar) before the chase */
  alert: number;
  /** s between attacks [min, max] */
  cooldown: [number, number];
  attacks: AttackDef[];
}

// ------------------------------------------------------------------ balance table
// Knight reference: run 5 m/s, sprint 7.8, swings A 10 / B 12 / finisher 24 damage (combat.ts ATTACKS), health 100 (player side).
// Clip timings were measured offline from the attacking limb's speed (peak +-40%, like avatar.ts arcs).
export const ENEMIES = {
  /** big, slow, telegraphed; outrun it or bait the wind-up */
  troll: {
    hp: 260, poise: 70, stagger: 1.3, mass: 5, radius: 0.85, walk: 1.0, run: 2.3, turn: 2.2, notice: 24, lose: 50, alert: 1.2, cooldown: [1.0, 2.2],
    attacks: [
      { clip: 'attack1', ts: 1, t0: 0.52, t1: 0.86, end: 1.45, reach: 3.3, cone: 1.0, damage: 26, heavy: false, lunge: 1.5 }, // backhand mace sweep
      { clip: 'attack2', ts: 0.9, t0: 1.12, t1: 1.34, end: 2.05, reach: 3.0, cone: 0.6, damage: 40, heavy: true, lunge: 2.5 }, // overhead smash
    ],
  },
  /** aggressive: charges from range, swipes up close */
  bear: {
    hp: 140, poise: 45, stagger: 1.0, mass: 3, radius: 1.0, walk: 1.4, run: 6.0, turn: 3.5, notice: 26, lose: 55, alert: 0.9, cooldown: [0.6, 1.4],
    attacks: [
      { clip: 'swipe', ts: 1.15, t0: 0.6, t1: 0.98, end: 1.6, reach: 2.6, cone: 0.9, damage: 18, heavy: false, lunge: 1.2 },
      { clip: 'maul', ts: 1, t0: 0.95, t1: 1.22, end: 2.0, reach: 2.5, cone: 0.8, damage: 30, heavy: true, lunge: 0 }, // rears up
      { clip: 'charge', ts: 1, t0: 0.25, t1: 0.7, end: 1.05, reach: 2.6, start: [4.5, 9], cone: 0.7, damage: 24, heavy: true, lunge: 7 },
    ],
  },
  /** fast, fragile: skitters in bursts, rears back and lunges */
  spider: {
    hp: 40, poise: 12, stagger: 0.7, mass: 0.8, radius: 0.9, walk: 2.0, run: 6.5, turn: 6, notice: 22, lose: 45, alert: 0.5, cooldown: [0.5, 1.2],
    attacks: [{ clip: 'lunge', ts: 1.6, t0: 1.4, t1: 1.62, end: 2.05, reach: 2.4, cone: 0.8, damage: 12, heavy: false, lunge: 5 }],
  },
  /** shambling swordsman (only with the Mesh2Motion zombie clips in public/assets/anims/) */
  undead: {
    hp: 70, poise: 22, stagger: 0.9, mass: 1, radius: 0.4, walk: 0.9, run: 2.6, turn: 4, notice: 20, lose: 45, alert: 1.4, cooldown: [0.8, 1.8],
    attacks: [{ clip: 'slash', ts: 1.1, t0: 0.5, t1: 0.95, end: 1.45, reach: 2.2, cone: 0.9, damage: 16, heavy: false, lunge: 1.5 }],
  },
} satisfies Record<string, EnemyDef>;
export type EnemyKind = keyof typeof ENEMIES;

/** poise taken by a hit of weight 1 (light swing 0.4 -> 12) */
export const POISE_PER_WEIGHT = 30;
/** s without hits before poise refills (at half its max per second) */
const POISE_REGEN_AFTER = 2.5;

// ------------------------------------------------------------------ brain

export type State = 'rise' | 'idle' | 'wander' | 'notice' | 'chase' | 'windup' | 'attack' | 'recover' | 'stagger' | 'dead';
/** what the runtime must act on this step: alert roar, telegraph, whoosh, or resolve the blow against the knight */
export type BrainEvent = 'notice' | 'windup' | 'swing' | 'strike' | null;

export interface Brain {
  def: EnemyDef;
  x: number; z: number; yaw: number; speed: number;
  /** knockback glide, m/s */
  vx: number; vz: number;
  state: State; t: number; dur: number;
  hp: number; poise: number;
  /** s since the last hit */
  calm: number;
  /** current attack index; its blow was resolved (landed, blocked, parried or dodged) */
  atk: number; resolved: boolean;
  /** the current stagger is a real break (poise or parry), not a block recoil: opens the execution finisher */
  broken: boolean;
  cool: number;
  tx: number; tz: number;
  /** heading bias (rad) from trunk avoidance; set by the runtime before think() */
  avoid: number;
}

export const brain = (def: EnemyDef, x: number, z: number, yaw: number, state: State = 'idle', dur = 1): Brain => ({
  def, x, z, yaw, speed: 0, vx: 0, vz: 0, state, t: 0, dur, hp: def.hp, poise: def.poise, calm: 99,
  atk: 0, resolved: false, broken: false, cool: 0, tx: x, tz: z, avoid: 0,
});

export const wrap = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const enter = (b: Brain, s: State, dur = 0) => { b.state = s; b.t = 0; b.dur = dur; };

export interface Ctx { px: number; pz: number; alive: boolean; r: () => number }

/** the knight is inside attack `a`'s reach and cone */
export function inReach(b: Brain, a: AttackDef, px: number, pz: number) {
  const dx = px - b.x, dz = pz - b.z;
  return Math.hypot(dx, dz) <= a.reach && Math.abs(wrap(Math.atan2(dx, dz) - b.yaw)) <= a.cone;
}

/** an attack usable from `dist` (random among them), or -1 */
function pick(d: EnemyDef, dist: number, r: () => number) {
  let n = 0, chosen = -1;
  d.attacks.forEach((a, i) => {
    const [lo, hi] = a.start ?? [0, a.reach * 0.85];
    if (dist >= lo && dist <= hi && r() * ++n < 1) chosen = i; // reservoir pick
  });
  return chosen;
}

/** One step: transitions, facing, speed, position. Returns what the runtime must act on. */
export function think(b: Brain, dt: number, c: Ctx): BrainEvent {
  const d = b.def;
  b.t += dt; b.calm += dt; b.cool -= dt;
  if (b.calm > POISE_REGEN_AFTER) b.poise = Math.min(d.poise, b.poise + d.poise * 0.5 * dt);
  b.x += b.vx * dt; b.z += b.vz * dt;
  const f = Math.exp(-7 * dt);
  b.vx *= f; b.vz *= f;
  if (b.state === 'dead') return null;

  const dx = c.px - b.x, dz = c.pz - b.z, dist = Math.hypot(dx, dz), toP = Math.atan2(dx, dz);
  let ev: BrainEvent = null, want = 0, head = b.yaw, turn = d.turn, steer = true;
  switch (b.state) {
    case 'rise':
      if (b.t > b.dur) enter(b, 'chase');
      break;
    case 'idle': case 'wander':
      if (c.alive && dist < d.notice) { enter(b, 'notice', d.alert); ev = 'notice'; break; }
      if (b.state === 'idle') {
        if (b.t > b.dur) { // prowl: an 8 m leg roughly toward the knight, so encounters happen
          const a = toP + (c.r() - 0.5) * 2;
          b.tx = b.x + Math.sin(a) * 8; b.tz = b.z + Math.cos(a) * 8;
          enter(b, 'wander', 12);
        }
      } else {
        head = Math.atan2(b.tx - b.x, b.tz - b.z); want = d.walk;
        if (Math.hypot(b.tx - b.x, b.tz - b.z) < 1 || b.t > b.dur) enter(b, 'idle', 1 + 3 * c.r());
      }
      break;
    case 'notice':
      head = toP;
      if (b.t > b.dur) enter(b, 'chase');
      break;
    case 'chase': {
      if (!c.alive || dist > d.lose) { enter(b, 'idle', 2); break; }
      head = toP;
      const i = b.cool <= 0 && Math.abs(wrap(toP - b.yaw)) < 0.45 ? pick(d, dist, c.r) : -1;
      if (i >= 0) { b.atk = i; b.resolved = false; enter(b, 'windup'); ev = 'windup'; break; }
      const stop = d.attacks[0].reach * 0.7;
      want = dist <= stop ? 0 : dist > 6 ? d.run : d.walk + (d.run - d.walk) * clamp((dist - stop) / (6 - stop), 0, 1);
      break;
    }
    case 'windup': case 'attack': case 'recover': {
      const a = d.attacks[b.atk], ct = b.t * a.ts; // clip time; one clock across the three phases
      if (b.state === 'windup') {
        if (ct < a.t0 * 0.7) { head = toP; turn = d.turn * 1.5; } // tracks the knight, then commits
        if (ct >= a.t0) { b.state = 'attack'; ev = 'swing'; }
      } else if (b.state === 'attack') {
        // check before leaving the window: at low fps one step can jump past the whole active window
        if (!b.resolved && c.alive && inReach(b, a, c.px, c.pz)) ev = 'strike';
        if (ct >= a.t1) b.state = 'recover';
      } else if (ct >= a.end) { enter(b, 'chase'); b.cool = d.cooldown[0] + (d.cooldown[1] - d.cooldown[0]) * c.r(); }
      if (ct > a.t0 - 0.15 && ct < a.t1) { // step-in, stopping short of the knight
        steer = false;
        if (dist > Math.max(d.radius + 0.9, a.reach * 0.6)) { want = a.lunge; b.speed = Math.max(b.speed, a.lunge * 0.6); }
      }
      break;
    }
    case 'stagger':
      if (b.t > b.dur) enter(b, 'chase');
      break;
  }

  const err = wrap(head + (steer ? b.avoid : 0) - b.yaw);
  if (b.state === 'chase' || b.state === 'wander') want *= Math.max(0.3, Math.cos(err)); // slow down to turn: no orbiting
  b.speed += (want - b.speed) * Math.min(1, dt * 4);
  b.yaw = wrap(b.yaw + clamp(err, -turn * dt, turn * dt));
  b.x += Math.sin(b.yaw) * b.speed * dt;
  b.z += Math.cos(b.yaw) * b.speed * dt;
  return ev;
}

/** A blow from the knight: damage, poise, knockback along (dx, dz). Returns what it did (null on a corpse). */
export function applyHit(b: Brain, damage: number, weight: number, knockback: number, dx: number, dz: number, poise = weight * POISE_PER_WEIGHT): 'hit' | 'stagger' | 'kill' | null {
  if (b.state === 'dead') return null;
  const d = b.def;
  b.hp -= damage; b.calm = 0;
  b.vx += (dx * knockback) / d.mass; b.vz += (dz * knockback) / d.mass;
  if (b.hp <= 0) { enter(b, 'dead'); b.speed = 0; return 'kill'; }
  b.poise -= poise; // the attack table's poise column (kicks: little damage, big stagger)
  if (b.poise <= 0) { b.poise = d.poise; enter(b, 'stagger', d.stagger * (0.8 + 0.4 * weight)); b.speed = 0; b.broken = true; return 'stagger'; }
  if (b.state === 'idle' || b.state === 'wander' || b.state === 'notice') enter(b, 'chase'); // provoked
  return 'hit';
}

/** The knight's answer to a blow: a parry breaks the attacker for long, a block makes it recoil, a dodge is a whiff. */
export function rebuff(b: Brain, res: string): 'parried' | 'blocked' | null {
  b.resolved = true;
  if (b.state === 'dead') return null;
  if (res === 'parried') { enter(b, 'stagger', b.def.stagger * 2.2); b.poise = b.def.poise; b.speed = 0; b.broken = true; return 'parried'; }
  if (res === 'blocked') { enter(b, 'stagger', 0.45); b.speed = 0; b.broken = false; return 'blocked'; } // recoil only: no finisher
  return null;
}

/** Heading bias (rad, + = toward +x when facing +z) that swerves around trunks within 3.5 m ahead. */
export function avoidSteer(x: number, z: number, yaw: number, r: number, cols: readonly { x: number; z: number; r: number }[]) {
  const fx = Math.sin(yaw), fz = Math.cos(yaw);
  let bias = 0;
  for (const c of cols) {
    const dx = c.x - x, dz = c.z - z, ahead = dx * fx + dz * fz, side = dx * fz - dz * fx, clear = c.r + r + 0.3;
    if (ahead <= 0 || ahead > 3.5 || Math.abs(side) >= clear) continue;
    bias += (side >= 0 ? -1 : 1) * (1 - ahead / 3.5) * (1 - Math.abs(side) / clear) * 1.6; // turn away from the trunk's side
  }
  return clamp(bias, -1.2, 1.2);
}

/** Spawn point 30-60 m out, behind the view first (ok() also rejects what the camera sees). Writes out, false if none. */
export function ringSpawn(px: number, pz: number, viewYaw: number, r: () => number, ok: (x: number, z: number) => boolean, out: number[]) {
  for (let k = 0; k < 16; k++) {
    const a = viewYaw + Math.PI + (r() - 0.5) * (k < 10 ? 2.2 : 4.2), d = 30 + 30 * Math.sqrt(r());
    const x = px + Math.sin(a) * d, z = pz + Math.cos(a) * d;
    if (ok(x, z)) { out[0] = x; out[1] = z; return true; }
  }
  return false;
}

/** Asserts on the pure logic (state machine, damage window, poise / stagger, parry, avoidance, spawn ring). Throws on failure. */
export function enemiesSelfCheck() {
  const ok = (c: boolean, m: string) => { if (!c) throw new Error(`enemiesSelfCheck: ${m}`); };
  let seed = 7;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const dt = 1 / 60, troll = ENEMIES.troll as EnemyDef;

  // idle troll 30 m south of the knight: prowls toward it, notices, roars, chases, winds up, swings, strikes once, recovers
  const b = brain(troll, 0, -30, 0, 'idle', 0.5);
  const seen: string[] = [], evs: string[] = [];
  let strikeAt = -1;
  for (let t = 0; t < 60 && !(seen.includes('recover') && b.state === 'chase'); t += dt) {
    const ev = think(b, dt, { px: 0, pz: 0, alive: true, r });
    if (seen[seen.length - 1] !== b.state) seen.push(b.state);
    if (ev) evs.push(ev);
    if (ev === 'strike') { strikeAt = b.t * troll.attacks[b.atk].ts; b.resolved = true; }
  }
  ok(seen.slice(0, 2).join() === 'idle,wander', `prowls first (${seen.join()})`);
  const i = seen.indexOf('notice');
  ok(i > 0 && seen.slice(i, i + 5).join() === 'notice,chase,windup,attack,recover', `combat sequence ${seen.join()}`);
  ok(evs.join() === 'notice,windup,swing,strike', `events ${evs.join()}`);
  const a = troll.attacks[b.atk];
  ok(strikeAt >= a.t0 && strikeAt < a.t1, `strike inside the active window (${strikeAt.toFixed(2)} vs ${a.t0}-${a.t1})`);
  ok(Math.hypot(b.x, b.z) < 3.4, `closed in to reach (${Math.hypot(b.x, b.z).toFixed(2)} m)`);
  ok(b.cool > 0, 'cooldown after an attack');

  // a dodge (blow never resolved) whiffs: no second strike once the knight leaves the cone
  const w = brain(troll, 0, -2, 0, 'chase');
  w.cool = 0;
  let strikes = 0;
  for (let t = 0; t < 3; t += dt) {
    const ev = think(w, dt, { px: t < 0.3 ? 0 : 6, pz: t < 0.3 ? 0 : -2, alive: true, r }); // sidesteps out of the cone
    if (ev === 'strike') strikes++;
  }
  ok(strikes === 0, 'out of the cone: no strike');

  // poise: light hits chip it, the breaking hit staggers and refills; stagger recovers into the chase
  const p = brain(troll, 0, 0, 0, 'chase');
  ok(applyHit(p, 10, 0.4, 2, 1, 0) === 'hit' && p.poise === 70 - 12, 'light hit takes 12 poise');
  ok(Math.abs(p.vx - 0.4) < 1e-9 && p.vz === 0, 'knockback along the blade / mass');
  applyHit(p, 10, 1, 0, 1, 0); // 28 left
  ok(applyHit(p, 10, 1, 0, 1, 0) === 'stagger' && p.state === 'stagger' && p.poise === 70, 'third blow breaks poise');
  ok(Math.abs(p.dur - 1.3 * 1.2) < 1e-9, 'heavy break staggers longer');
  for (let t = 0; t < 2; t += dt) think(p, dt, { px: 5, pz: 0, alive: true, r });
  ok(p.state !== 'stagger', 'recovers from the stagger');
  // poise refills after a quiet spell
  const q = brain(troll, 0, 0, 0, 'idle', 99);
  applyHit(q, 1, 0.4, 0, 1, 0);
  for (let t = 0; t < 6; t += dt) think(q, dt, { px: 0, pz: 40, alive: false, r });
  ok(q.poise === 70, `poise regenerates (${q.poise})`);
  // death: hp gone -> dead, corpses ignore further hits; a parry staggers long, a block briefly
  const k = brain(ENEMIES.spider as EnemyDef, 0, 0, 0, 'chase');
  ok(applyHit(k, 24, 1, 3, 0, 1) === 'stagger' && applyHit(k, 24, 1, 3, 0, 1) === 'kill' && k.state === 'dead', 'two finishers kill a spider');
  ok(applyHit(k, 24, 1, 3, 0, 1) === null && think(k, dt, { px: 0, pz: 1, alive: true, r }) === null, 'corpse is inert');
  const pr = brain(troll, 0, 0, 0, 'attack');
  ok(rebuff(pr, 'parried') === 'parried' && pr.state === 'stagger' && Math.abs(pr.dur - 1.3 * 2.2) < 1e-9 && pr.resolved, 'parry: long stagger');
  ok(rebuff(brain(troll, 0, 0, 0, 'attack'), 'blocked') === 'blocked', 'block: recoil');
  ok(rebuff(brain(troll, 0, 0, 0, 'attack'), 'dodged') === null, 'dodge: whiff');
  // provoked: a hit on a wandering enemy starts the chase
  const pv = brain(troll, 0, 0, 0, 'wander', 9);
  applyHit(pv, 1, 0.1, 0, 1, 0);
  ok(pv.state === 'chase', 'hit wakes it');

  // avoidance: a trunk ahead and slightly to +x swerves toward -x (negative bias), and vice versa; behind is ignored
  ok(avoidSteer(0, 0, 0, 0.8, [{ x: 0.3, z: 2, r: 0.4 }]) < -0.2, 'swerve away from a trunk on the +x side');
  ok(avoidSteer(0, 0, 0, 0.8, [{ x: -0.3, z: 2, r: 0.4 }]) > 0.2, 'swerve away from a trunk on the -x side');
  ok(avoidSteer(0, 0, 0, 0.8, [{ x: 0, z: -2, r: 0.4 }, { x: 5, z: 2, r: 0.4 }]) === 0, 'ignore trunks behind / clear to the side');

  // spawn ring: 30-60 m out, behind the view direction (camera looks along +z here)
  const out = [0, 0];
  for (let n = 0; n < 200; n++) {
    ok(ringSpawn(10, 10, 0, r, () => true, out), 'ring finds a spot');
    const d = Math.hypot(out[0] - 10, out[1] - 10);
    ok(d >= 30 - 1e-9 && d <= 60 + 1e-9, `ring distance ${d.toFixed(1)}`);
    ok(out[1] - 10 < -d * 0.4, 'first pick is behind the camera');
  }
  ok(!ringSpawn(0, 0, 0, r, () => false, out), 'gives up when nothing is valid');
  return true;
}
