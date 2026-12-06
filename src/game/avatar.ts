import * as THREE from 'three/webgpu';
import { loadGLTF } from '../assets';
import { painterlyFromLoaded } from '../painterly/material';
import { createRetargeter } from './retarget';
import { tuning, type MoveState } from './controller';
import { bus } from './events';
import { ATTACKS } from './combat';
import { Combo, MOVES, findArc, type Arc, type Ctx, type HitMode, type MoveDef, type Phase } from './moves';

export interface AvatarInput {
  speed: number;            // horizontal m/s (controller.speed)
  state: MoveState;         // 'ground' | 'air' | 'roll'
  jumped: boolean; landed: boolean; rolled: boolean; // latched since the previous update
  attack: boolean;          // light press this frame
  chop: boolean;            // a tree is in reach and in front: a light from neutral becomes a chop
  heavy?: boolean;          // heavy press this frame (E / middle mouse / LMB held)
  kick?: boolean;           // kick press this frame
  block?: boolean;          // guard held
  sprint?: boolean;         // sprint key held (sprint attack)
  /** m to the soft-locked target's surface: lunges close the gap and stop short of it (undefined / Infinity: none) */
  reach?: number;
  /** foes within ground-pound range */
  crowd?: number;
  /** a staggered enemy in reach: the next light is a finisher */
  execute?: boolean;
  /** local velocity while guarding (x toward the knight's left, y forward): strafe / backpedal legs; null = free locomotion */
  stance?: THREE.Vector2 | null;
  /** first person: head and helmet collapse so the camera sees the body, not the inside of the helm */
  firstPerson?: boolean;
}

/** What the current move asks of the controller this frame (root motion and steering). */
export interface Drive {
  /** 0..1 multiplier on player-driven speed (full-body swings plant the feet, upper-body swings keep running) */
  scale: number;
  /** m/s forward along the facing: lunges and authored root motion */
  push: number;
  /** face the attack target / aim while true */
  face: boolean;
  /** airborne vertical velocity override (plunge: hang, then dive); null = physics */
  vy: number | null;
  /** hurt / dead: no jump, no roll, keep the facing */
  lock: boolean;
}

/** The damaging part of the current attack, for the combat layer. */
export interface Strike {
  /** new id per swing: a target is hit at most once per id */
  id: number;
  kind: 'swing' | 'chop';
  /** 0, 1 light; 2 heavy / finisher (trees take a full chop) */
  step: number;
  /** in its damaging window */
  active: boolean;
  /** ATTACKS key */
  attack: string;
  /** how combat finds the targets */
  hit: HitMode;
}

export interface Avatar {
  readonly object: THREE.Object3D; // the integrator sets position (feet) and rotation.y (yaw, 0 = +Z) every frame
  twos: boolean;                    // on-twos: pose steps at 12 fps (comic motion); the integrator toggles it with T
  readonly drive: Drive;
  /** ATTACKS key of the move playing, or null */
  readonly move: string | null;
  /** s the guard has been up (parry while small), -1 when not guarding */
  readonly guard: number;
  update(dt: number, i: AvatarInput): void;
  /** current attack or null; read after update (the object is reused) */
  strike(): Strike | null;
  /** world hilt (blade base) and tip of the weapon in hand; call after update */
  blade(hilt: THREE.Vector3, tip: THREE.Vector3): void;
  /** world eye position for first person (head bone + small forward offset); call after update */
  head(out: THREE.Vector3): THREE.Vector3;
  /** hit reaction; heavy = knocked down (then gets up) */
  hurt(heavy: boolean): void;
  /** a blow landed on the guard: the guard flinches */
  blocked(perfect: boolean): void;
  die(): void;
  /** back to idle at once (respawn, under the fade) */
  revive(): void;
}

const HEAD_HEIGHT = 1.68; // m, head bone above the feet in the bind pose
const FADE = 0.15; // s, default crossfade
const FRAME = 1 / 24; // Mesh2Motion one-shots end on a junk loop-closure key: finish fading one frame early
/**
 * Locomotion layer. strafe-right moves the body to its LEFT and strafe-left to its right (measured: the planted foot
 * slides the other way), so they sit in the slots for the direction they really go.
 */
const LOCO = ['idle-sword', 'walk', 'jog', 'sprint', 'walk-backwards', 'strafe-right', 'strafe-left'];
/** ground speed (m/s at this scale) of each loco clip, measured from the planted foot's slide */
const NATURAL = [0, 0.75, 4.7, 7.0, 1.0, 0.75, 0.75];
const ROLL_DOWN = 1.0; // roll clip time when the feet are back under the knight: lands on tuning.rollTime
const ROLL_RECOVER = 0.2; // s of get-up shown after the controller's roll ends
const LAND_TS = 1.5, LAND_END = 0.45; // landing squat: faster, cut at this clip time
const TAKEOFF = 0.12; // s of jump-start before an attack may plunge (the press is buffered until then)
const KNOCK_END = 0.68; // hit-knockback clip time flat on the back; the get-up is the roll's tail
const PLUNGE_HOLD = 0.86, PLUNGE_V = 16; // air-vertical clip time with the blade overhead (then dive at m/s)
const GUARD_HOLD = 0.3; // sword-block clip time with the guard up
const EYE = new THREE.Vector3(0, 0.07, 0.12); // m from the head bone, in the avatar's yaw frame
const GRIP = /^(hand|index\d|middle\d|ring\d|pinky\d|thumb\d)r_/; // right hand + fingers
const ARM = /^(shoulder|arm_stretch|forearm_stretch)r_/; // roll also holds the arm: its ground push stabs the blade ~0.8 m into the floor
/** spine and everything above it: the layer a swing owns while the legs keep running */
const UPPER = /^(spine_01x|neckx|headx|shoulder[lr]|arm_|forearm_|hand[lr]|index|middle|ring|pinky|thumb)/;
/** run faster than this (m/s) and a swing plays on the upper body only */
const MOVING_SWING = 1.6;
/** unarmed clips: the sword hand keeps the idle-sword grip (runner fists swing the blade through the torso) */
const UNARMED = ['walk', 'jog', 'sprint', 'walk-backwards', 'strafe-left', 'strafe-right', 'jump-start', 'jump-air', 'jump-land', 'roll',
  'kick-front', 'kick-spin', 'hit-chest', 'hit-head', 'hit-knockback', 'death-a', 'death-b'];
const DEFS: MoveDef[] = Object.values(MOVES);
const CLIPS = [...new Set([...LOCO, 'jump-start', 'jump-air', 'jump-land', 'roll', 'sword-regular-a-rec', 'sword-regular-b-rec', 'sword-block',
  'hit-chest', 'hit-head', 'hit-knockback', 'death-a', 'death-b', ...DEFS.map((m) => m.clip)])];
const NO_ARC: Arc = { t0: Infinity, t1: Infinity, peak: Infinity };

const _eye = new THREE.Vector3(), _pos = new THREE.Vector3();
const clamp = THREE.MathUtils.clamp;

/** The Forgotten Knight, Mesh2Motion clips retargeted at load, sword socketed in the right hand. Call once: it mutates the cached glTF. */
export async function loadAvatar(): Promise<Avatar> {
  const [knight, rig, ...anims] = await Promise.all(['knight.glb', 'anims/skeleton.glb', ...CLIPS.map((c) => `anims/${c}.glb`)].map(loadGLTF));
  const scene = knight.scene;
  const all: THREE.Object3D[] = [];
  scene.traverse((o) => all.push(o));
  const find = (re: RegExp) => all.find((o) => re.test(o.name))!;

  const mats = new Map<THREE.Material, THREE.Material>();
  let skeleton!: THREE.Skeleton;
  for (const o of all) {
    const m = o as THREE.SkinnedMesh;
    if (!m.isMesh) continue;
    const src = m.material as THREE.Material; // top_armor glow: KHR strength 10 * 0.15 -> a hot accent
    // no cloak (art direction): cloak_mat is the only mesh skinned to the c_tail bones
    if (src.name === 'cloak_mat') { m.removeFromParent(); m.geometry.dispose(); continue; }
    if (!mats.has(src)) mats.set(src, painterlyFromLoaded(src, { rim: 0.5, crisp: 1, rimColor: 0xcfe3ff, emissiveScale: 0.15, ink: true, nearFade: false }));
    m.material = mats.get(src)!;
    m.castShadow = m.receiveShadow = true;
    if (m.isSkinnedMesh) { m.frustumCulled = false; skeleton = m.skeleton; } // bind-pose bounds don't follow the animation
  }

  // sword socket: the default node pose is an action pose with the sword already in the fist
  const handR = find(/^handr_/), headBone = find(/^headx_/), sword = find(/^sword/), toes = find(/^toes_01l_/);
  scene.updateMatrixWorld(true);
  const gy = sword.worldToLocal(handR.getWorldPosition(new THREE.Vector3())).y; // grip height on the blade axis
  handR.attach(sword);
  sword.scale.setScalar(1); // drop the action pose's arm stretch (bind scale is 1)
  // That pose leans on a planted sword (blade out of the pinky side); Mesh2Motion swings a forward grip,
  // so flip the sword end-for-end through the fist, or every slash cuts behind the knight.
  sword.position.add(new THREE.Vector3(0, 2 * gy, 0).applyQuaternion(sword.quaternion));
  sword.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI));

  // blade endpoints in sword space: the long axis of its bbox, the tip being the end away from the fist
  scene.updateMatrixWorld(true);
  const box = new THREE.Box3();
  sword.traverse((o) => {
    const g = (o as THREE.Mesh).geometry;
    if (!g) return;
    g.computeBoundingBox();
    const m = new THREE.Matrix4().copy(sword.matrixWorld).invert().multiply(o.matrixWorld);
    box.union(g.boundingBox!.clone().applyMatrix4(m));
  });
  const size = box.getSize(new THREE.Vector3()), axis = size.x > size.y ? (size.x > size.z ? 'x' : 'z') : (size.y > size.z ? 'y' : 'z');
  const grip = sword.worldToLocal(handR.getWorldPosition(new THREE.Vector3()));
  const lo = box.getCenter(new THREE.Vector3()), hi = lo.clone();
  lo[axis] = box.min[axis]; hi[axis] = box.max[axis];
  const tipLocal = lo.distanceTo(grip) > hi.distanceTo(grip) ? lo : hi;
  const hiltLocal = grip.clone().lerp(tipLocal, 0.18); // just above the crossguard

  const retarget = createRetargeter(scene, skeleton, rig.scene); // knight + rig still at identity here
  const clip: Record<string, THREE.AnimationClip> = {};
  CLIPS.forEach((c, n) => (clip[c] = retarget(anims[n].animations[0])));
  for (const c of UNARMED) {
    clip[c].tracks = clip[c].tracks.map((t) => GRIP.test(t.name) || (c === 'roll' && ARM.test(t.name))
      ? new THREE.QuaternionKeyframeTrack(t.name, [0], clip['idle-sword'].tracks.find((k) => k.name === t.name)!.values.slice(0, 4))
      : t);
  }

  const object = new THREE.Group();
  object.name = 'knight';
  object.add(scene);
  object.scale.setScalar(HEAD_HEIGHT / headBone.getWorldPosition(new THREE.Vector3()).y); // ~0.74
  object.updateMatrixWorld(true);

  // --- authored root motion (-rm clips): the forward hip travel becomes a controller drive, the hips play in place
  const roots = new Map<string, { times: ArrayLike<number>; z: Float32Array }>();
  for (const d of DEFS) {
    if (!d.rm || roots.has(d.clip)) continue;
    const tr = clip[d.clip].tracks.find((t) => t.name.endsWith('.position'))!; // retarget's hip track
    const hip = scene.getObjectByName(tr.name.slice(0, -'.position'.length))!;
    const m = hip.parent!.matrixWorld, inv = m.clone().invert(), p = new THREE.Vector3(), v = tr.values;
    const z = new Float32Array(tr.times.length);
    let z0 = 0;
    for (let f = 0; f < z.length; f++) {
      p.fromArray(v, f * 3).applyMatrix4(m); // world metres: the object scale is in m
      if (f === 0) z0 = p.z;
      z[f] = p.z - z0; p.z = z0;
      p.applyMatrix4(inv).toArray(v, f * 3);
    }
    roots.set(d.clip, { times: tr.times, z });
  }
  const zAt = (r: { times: ArrayLike<number>; z: Float32Array }, t: number) => {
    const ts = r.times, n = ts.length;
    if (t <= ts[0]) return r.z[0];
    if (t >= ts[n - 1]) return r.z[n - 1];
    let a = 0, b = n - 1;
    while (b - a > 1) { const c = (a + b) >> 1; if (ts[c] <= t) a = c; else b = c; }
    return r.z[a] + (r.z[b] - r.z[a]) * ((t - ts[a]) / (ts[b] - ts[a]));
  };
  /** authored forward speed (m/s of clip time) at clip time t */
  const rmVel = (d: MoveDef, t: number) => { const r = roots.get(d.clip)!; return (zAt(r, t + 1 / 60) - zAt(r, t - 1 / 60)) * 30; };

  // --- measure each move's damaging arc (no hand-tuned frame numbers): blade tip speed; kicks: the kicking toes;
  // slams: where the sword hand hits the ground
  const arcs = new Map<MoveDef, Arc>();
  {
    const probe = new THREE.AnimationMixer(scene);
    for (const d of DEFS) {
      if (d.hit === 'none') { arcs.set(d, NO_ARC); continue; }
      const c = clip[d.clip], from = d.from ?? 0, to = d.to ?? c.duration - FRAME; // skip the junk loop-closure key (b peaks there at 185 m/s)
      const a = probe.clipAction(c).play();
      const pts: THREE.Vector3[] = [];
      for (let t = from; t <= to; t += 1 / 60) {
        a.time = t; probe.update(0); object.updateMatrixWorld(true);
        pts.push(d.hit === 'cone' ? toes.getWorldPosition(new THREE.Vector3()) : d.hit === 'aoe' ? handR.getWorldPosition(new THREE.Vector3()) : sword.localToWorld(tipLocal.clone()));
      }
      a.stop();
      arcs.set(d, findArc(pts, from, d.hit === 'aoe'));
    }
    probe.stopAllAction();
    probe.uncacheRoot(scene);
  }

  // every action always plays; weights are driven by hand below so per bone they sum to 1
  const mixer = new THREE.AnimationMixer(scene);
  const overlays: THREE.AnimationAction[] = [], ovFade: number[] = [], ovUp: boolean[] = [];
  const fadeOf = new Map<THREE.AnimationAction, number>();
  const sub = (c: THREE.AnimationClip, upper: boolean | null, name: string) => // own clip object = own action; tracks are shared
    new THREE.AnimationClip(name, c.duration, upper === null ? c.tracks : c.tracks.filter((t) => UPPER.test(t.name) === upper));
  const act = (c: THREE.AnimationClip, fade = FADE, up = false, once = true) => {
    const a = mixer.clipAction(c);
    if (once) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
    a.weight = 0;
    overlays.push(a); ovFade.push(fade); ovUp.push(up); fadeOf.set(a, fade);
    return a.play();
  };
  const loop = (c: THREE.AnimationClip) => { const a = mixer.clipAction(c); a.weight = 0; return a.play(); };
  // locomotion split in two layers: legs (always theirs unless a full-body move plays) and torso (yields to swings too)
  const locoLo = LOCO.map((c) => loop(sub(clip[c], false, `${c}_`)));
  const locoUp = LOCO.map((c) => loop(sub(clip[c], true, `${c}^`)));
  const dur = LOCO.map((c) => clip[c].duration);
  for (let n = 1; n < LOCO.length; n++) locoLo[n].timeScale = locoUp[n].timeScale = 0; // phase-locked below: all cycles start on the left foot
  // moves: one action per def (defs sharing a clip get their own copy), plus an upper-body twin for moving slashes
  const acts = new Map<MoveDef, { full: THREE.AnimationAction; up: THREE.AnimationAction | null }>();
  for (const d of DEFS) {
    acts.set(d, { full: act(sub(clip[d.clip], null, d.name), d.fade), up: d.upper ? act(sub(clip[d.clip], true, `${d.name}^`), d.fade, true) : null });
  }
  const recs = new Map<string, { full: THREE.AnimationAction; up: THREE.AnimationAction }>();
  for (const r of ['sword-regular-a-rec', 'sword-regular-b-rec']) recs.set(r, { full: act(clip[r]), up: act(sub(clip[r], true, `${r}^`), FADE, true) });
  const jumpStart = act(clip['jump-start']), jumpAir = act(clip['jump-air'], FADE, false, false), land = act(clip['jump-land']), roll = act(clip['roll']);
  const getup = act(sub(clip['roll'], null, 'getup'), 0.3); // the roll's tail stands the knight up after a knockdown
  const hitChest = act(clip['hit-chest'], 0.08), hitHead = act(clip['hit-head'], 0.08), knock = act(clip['hit-knockback'], 0.1);
  const deaths = [act(clip['death-a'], 0.2), act(clip['death-b'], 0.2)];
  const guardAct = act(sub(clip['sword-block'], true, 'guard^'), 0.1, true);

  let cur: THREE.AnimationAction | null = null, curEnd = 0; // overlay owning the body (or upper body), clip time to start its fade-out
  let mv: MoveDef | null = null, arc = NO_ARC, cancelT = 0, upper = false, rec: THREE.AnimationAction | null = null;
  let hurting = false, knocked = false, dead = false, alt = false, guardT = -1;
  let phase = 0, acc = 0, strikeId = 0, moveT = 0, lunge = 0, rmK = 1, sinceRoll = 99, rolling = false;
  // the blade on screen lags the clip clock by the crossfade (weights ramp over FADE) and the cut's tail plays while
  // the swing hands over, so a strike runs on its own clock (in clip time) and stays live FADE past the measured arc
  let strike: { def: MoveDef; arc: Arc; t: number; ts: number; swung: boolean } | null = null;
  const out: Strike = { id: 0, kind: 'swing', step: 0, active: false, attack: '', hit: 'blade' };
  const drive: Drive = { scale: 1, push: 0, face: false, vy: null, lock: false };
  const combo = new Combo();
  const ctx: Ctx = { speed: 0, sprint: false, air: false, afterRoll: false, crowd: 0, execute: false, chop: false };
  const w = LOCO.map(() => 0);

  const play = (a: THREE.AnimationAction, ts = 1, from = 0, end = a.getClip().duration - FRAME - (fadeOf.get(a) ?? FADE) * ts) => {
    a.reset().timeScale = ts; // keeps its weight: a re-trigger mid-fade doesn't pop
    a.time = from;
    cur = a; curEnd = end;
  };
  const abort = () => { mv = null; rec = null; strike = null; hurting = knocked = false; combo.end(); combo.clear(); };
  const start = (d: MoveDef, i: AvatarInput) => {
    const s = acts.get(d)!, ts = d.ts ?? 1, from = d.from ?? 0;
    upper = !!s.up && i.speed > MOVING_SWING; // decided per swing: a running slash keeps the legs, a standing one steps in
    const a = upper ? s.up! : s.full, to = d.to ?? a.getClip().duration - FRAME;
    play(a, ts, from, d === MOVES.plunge ? Infinity : to - (d.fade ?? FADE) * ts);
    mv = d; rec = null; arc = arcs.get(d)!; moveT = 0;
    cancelT = d === MOVES.plunge ? Infinity : arc.t1 + (d.cancel ?? 0);
    // soft lock: close the gap to the target, never step into it
    const reach = i.reach ?? Infinity;
    lunge = d.lunge ?? 0;
    if (lunge > 0 && reach < 6) lunge = clamp(reach - 0.9, 0, Math.max(lunge * 2, 1.4));
    rmK = 1;
    if (d.rm && reach < 8) { const r = roots.get(d.clip)!; rmK = clamp((reach - 0.9) / Math.max(0.1, zAt(r, to) - zAt(r, from)), 0.35, 1); }
    strikeId++;
    strike = d.hit === 'none' ? null : { def: d, arc, t: from, ts, swung: false };
  };
  const phaseNow = (st: MoveState): Phase => {
    if (dead || hurting || st === 'roll') return 'busy';
    // takeoff: a press here is held (commit keeps it past BUFFER) until the feet are off the ground, else it plunges from 9 cm
    if (cur === jumpStart && cur.time < TAKEOFF) return 'commit';
    if (mv) {
      if (mv === MOVES.plunge) return 'busy';
      const t = cur!.time;
      return t < arc.t0 ? 'windup' : t < cancelT ? 'commit' : 'cancel';
    }
    return rec ? 'cancel' : 'idle';
  };
  const next = (air: boolean) => {
    if (mv) {
      const d = mv, r = d.rec ? recs.get(d.rec) : undefined;
      mv = null;
      if (r) { const a = upper ? r.up : r.full; play(a); rec = a; return; } // the recovery is the combo window
      cur = null; combo.end(); return;
    }
    if (rec) { rec = null; cur = null; combo.end(); return; }
    if (cur === knock) return play(getup, 1, ROLL_DOWN); // still hurting until it ends
    if (cur === jumpStart && air) return play(jumpAir, 1, 0, Infinity);
    hurting = knocked = false;
    cur = null; // fade back to locomotion
  };

  const avatar: Avatar = {
    object,
    twos: false,
    drive,
    get move() { return mv?.name ?? null; },
    get guard() { return guardT; },
    update(dt, i) {
      const air = i.state === 'air';
      if (i.state === 'roll') rolling = true;
      else { if (rolling) sinceRoll = 0; rolling = false; sinceRoll += dt; }

      if (!dead) {
        if (i.landed) {
          const plunging = mv === MOVES.plunge;
          abort();
          if (plunging) start(MOVES.plungeLand, i); else play(land, LAND_TS, 0, LAND_END);
        }
        if (i.jumped) { abort(); play(jumpStart); }
        if (i.rolled) { abort(); const ts = ROLL_DOWN / tuning.rollTime; play(roll, ts, 0, ROLL_DOWN + ROLL_RECOVER * ts); }
        if (air && !mv && !hurting && cur !== jumpStart && cur !== jumpAir) play(jumpAir, 1, 0, Infinity); // walked off a ledge

        // presses -> combo brain (buffer, cancel windows, which move)
        const ph = phaseNow(i.state);
        if (i.attack) combo.press('light', ph);
        if (i.heavy) combo.press('heavy', ph);
        if (i.kick) combo.press('kick', ph);
        ctx.speed = i.speed; ctx.sprint = !!i.sprint && i.speed > 6; ctx.air = air; ctx.afterRoll = !rolling && sinceRoll < 0.35;
        ctx.crowd = i.crowd ?? 0; ctx.execute = !!i.execute; ctx.chop = i.chop;
        const m = combo.tick(dt, ph, ctx);
        if (m) start(m, i);

        // guard: an upper-body pose held while the legs strafe; attacks take over and it comes back after
        if (i.block && !mv && !hurting && !air && i.state !== 'roll') {
          if (cur !== guardAct) { if (rec) { rec = null; combo.end(); } play(guardAct, 1, guardT >= 0 ? GUARD_HOLD : 0.05, Infinity); }
          if (guardAct.time >= GUARD_HOLD) guardAct.timeScale = 0;
          guardT = guardT < 0 ? 0 : guardT + dt;
        } else {
          if (cur === guardAct) cur = null;
          guardT = -1;
        }
      }

      // overlay weights ramp linearly; per bone, layers + overlays sum to 1
      let full = 0, up = 0;
      for (let n = 0; n < overlays.length; n++) {
        const a = overlays[n];
        a.weight = clamp(a.weight + (a === cur ? dt : -dt) / ovFade[n], 0, 1);
        if (ovUp[n]) up += a.weight; else full += a.weight;
      }
      full = Math.min(full, 1); up = Math.min(up, 1 - full);
      // locomotion: speed blend idle / walk / jog / sprint, or while guarding a direction blend walk / backpedal / strafes
      w.fill(0);
      const st = i.stance;
      if (st) {
        const f = clamp(i.speed / 0.9, 0, 1);
        const fw = Math.max(0, st.y) ** 2, bk = Math.max(0, -st.y) ** 2, lf = Math.max(0, st.x) ** 2, rt = Math.max(0, -st.x) ** 2;
        const sum = fw + bk + lf + rt || 1;
        w[0] = 1 - f; w[1] = (f * fw) / sum; w[4] = (f * bk) / sum; w[5] = (f * lf) / sum; w[6] = (f * rt) / sum;
      } else {
        const s = Math.min(i.speed, NATURAL[3]);
        let j = 1;
        while (j < 3 && s > NATURAL[j]) j++;
        const f = (s - NATURAL[j - 1]) / (NATURAL[j] - NATURAL[j - 1]);
        w[j - 1] = 1 - f; w[j] = f;
      }
      for (let n = 0; n < LOCO.length; n++) { locoLo[n].weight = w[n] * (1 - full); locoUp[n].weight = w[n] * (1 - full - up); }
      // one shared phase for the moving cycles, advanced so the blended stride matches the ground speed
      let wm = 0, v = 0, hz = 0;
      for (let n = 1; n < LOCO.length; n++) { wm += w[n]; v += w[n] * NATURAL[n]; hz += w[n] / dur[n]; }
      const prev = phase;
      if (wm > 0) phase = (phase + dt * clamp((i.speed * wm) / v, 0.75, st ? 1.8 : 1.4) * (hz / wm)) % 1;
      for (let n = 1; n < LOCO.length; n++) locoLo[n].time = locoUp[n].time = phase * dur[n];
      // footsteps for audio: every cycle starts on the left foot, the right lands half a cycle later
      if (wm > 0.4 && full < 0.5 && i.state === 'ground' && (phase < prev || (prev < 0.5 && phase >= 0.5))) {
        bus.emit('step', { who: 'player', kind: 'knight', pos: object.position, run: i.speed > 3 });
      }

      // root motion for the controller
      drive.scale = 1; drive.push = 0; drive.face = false; drive.vy = null; drive.lock = false;
      if (dead) { drive.scale = 0; drive.lock = true; }
      else if (hurting) { drive.scale = knocked ? 0 : 0.15; drive.lock = knocked; }
      else if (mv && cur) {
        const t = cur.time, ts = mv.ts ?? 1;
        moveT += dt;
        if (mv === MOVES.plunge) { // hang while the blade goes up, then dive
          drive.scale = 0.4;
          drive.vy = t >= PLUNGE_HOLD ? -PLUNGE_V : 0;
          if (t >= PLUNGE_HOLD) cur.timeScale = 0;
        } else {
          drive.face = t < arc.t1;
          if (upper) drive.scale = 0.7;
          else {
            drive.scale = mv.hit === 'chop' ? 0 : 0.12;
            if (mv.rm) drive.push = Math.max(0, rmVel(mv, t) * ts * rmK);
            else if (lunge > 0) { // decelerating push that covers `lunge` metres by the blade's peak speed
              const T = Math.max((arc.peak - (mv.from ?? 0)) / ts, 0.12);
              if (moveT < T) drive.push = (2 * lunge / T) * (1 - moveT / T);
            }
          }
        }
      } else if (rec && !upper) drive.scale = 0.5;
      else if (guardT >= 0) drive.scale = 0.3;

      if (strike) {
        strike.t += dt * strike.ts;
        if (!strike.swung && strike.t >= strike.arc.t0) { // whoosh
          strike.swung = true;
          _pos.copy(object.position).y += 1.2;
          bus.emit('swing', { by: 'player', attack: strike.def.name, weight: ATTACKS[strike.def.name]?.weight ?? 0.4, pos: _pos });
        }
        if (strike.t > strike.arc.t1 + FADE * strike.ts) strike = null;
      }
      acc += dt;
      const stp = this.twos ? Math.floor(acc * 12 + 1e-6) / 12 : acc; // on twos: pose only in 1/12 s steps
      if (stp > 0) { mixer.update(stp); acc -= stp; }
      headBone.scale.setScalar(i.firstPerson ? 1e-3 : 1); // the mixer never writes scale
      if (cur && cur.time >= curEnd) next(air);
    },
    strike() {
      if (!strike) return null;
      const d = strike.def;
      out.id = strikeId; out.kind = d.hit === 'chop' ? 'chop' : 'swing'; out.step = d.step;
      out.active = strike.t >= strike.arc.t0; out.attack = d.name; out.hit = d.hit;
      return out;
    },
    blade(hilt, tip) {
      hilt.copy(hiltLocal); sword.localToWorld(hilt);
      tip.copy(tipLocal); sword.localToWorld(tip);
    },
    head(o) {
      return headBone.getWorldPosition(o).add(_eye.copy(EYE).applyQuaternion(object.quaternion));
    },
    hurt(heavy) {
      if (dead) return;
      abort(); hurting = true; knocked = heavy; guardT = -1;
      if (heavy) play(knock, 1, 0, KNOCK_END - 0.1);
      else { alt = !alt; play(alt ? hitChest : hitHead, 1.15); }
    },
    blocked(perfect) {
      // flinch: the guard dips back into its raise and comes up again (a parry snaps less: the blade met it)
      if (cur === guardAct) { guardAct.time = perfect ? 0.16 : 0.1; guardAct.timeScale = 1.4; }
    },
    die() {
      abort(); dead = true; guardT = -1;
      play(deaths[Math.random() < 0.5 ? 0 : 1], 1, 0, Infinity);
    },
    revive() {
      abort(); dead = false; cur = null; guardT = -1;
      for (const a of overlays) a.weight = 0;
    },
  };
  // dev: the measured windows, for tuning (dbg.avatar.arcs)
  Object.assign(avatar, { arcs: Object.fromEntries(DEFS.map((d) => [d.name, arcs.get(d)])) });
  return avatar;
}
