import * as THREE from 'three/webgpu';
import { loadGLTF } from '../assets';
import { painterlyFromLoaded } from '../painterly/material';
import { createRetargeter } from './retarget';
import { tuning, type MoveState } from './controller';

export interface AvatarInput {
  speed: number;            // horizontal m/s (controller.speed)
  state: MoveState;         // 'ground' | 'air' | 'roll'
  jumped: boolean; landed: boolean; rolled: boolean; // latched since the previous update
  attack: boolean;          // left click this frame
  chop: boolean;            // a tree is in reach and in front: the attack becomes a chop
}

/** What the current attack asks of the controller this frame (root motion and steering). */
export interface Drive {
  /** 0..1 multiplier on player-driven speed (full-body swings plant the feet, upper-body swings keep running) */
  scale: number;
  /** m/s forward along the facing: the step-in lunge of a standing swing */
  push: number;
  /** face the attack target / aim while true */
  face: boolean;
}

/** The damaging part of the current attack, for the combat layer. */
export interface Strike {
  /** new id per swing: a target is hit at most once per id */
  id: number;
  kind: 'swing' | 'chop';
  /** 0, 1, 2 = combo step A, B, C (C is the heavy finisher) */
  step: number;
  /** the blade is in its damaging arc */
  active: boolean;
}

export interface Avatar {
  readonly object: THREE.Object3D; // the integrator sets position (feet) and rotation.y (yaw, 0 = +Z) every frame
  twos: boolean;                    // on-twos: pose steps at 12 fps (comic motion); the integrator toggles it with T
  readonly drive: Drive;
  update(dt: number, i: AvatarInput): void;
  /** current attack or null; read after update */
  strike(): Strike | null;
  /** world hilt (blade base) and tip of the weapon in hand; call after update */
  blade(hilt: THREE.Vector3, tip: THREE.Vector3): void;
  /** world eye position for first person (head bone + small forward offset); call after update */
  head(out: THREE.Vector3): THREE.Vector3;
}

const HEAD_HEIGHT = 1.68; // m, head bone above the feet in the bind pose
const FADE = 0.15; // s, every crossfade
const FRAME = 1 / 24; // Mesh2Motion one-shots end on a junk loop-closure key: finish fading one frame early
/** ground speed (m/s at this scale) of idle / walk / jog / sprint, measured from the planted foot's slide */
const NATURAL = [0, 0.75, 4.7, 7.0];
const ROLL_DOWN = 1.0; // roll clip time when the feet are back under the knight: lands on tuning.rollTime
const ROLL_RECOVER = 0.2; // s of get-up shown after the controller's roll ends
const LAND_TS = 1.5, LAND_END = 0.45; // landing squat: faster, cut at this clip time
const EYE = new THREE.Vector3(0, 0.07, 0.12); // m from the head bone, in the avatar's yaw frame
const GRIP = /^(hand|index\d|middle\d|ring\d|pinky\d|thumb\d)r_/; // right hand + fingers
const ARM = /^(shoulder|arm_stretch|forearm_stretch)r_/; // roll also holds the arm: its ground push stabs the blade ~0.8 m into the floor
/** spine and everything above it: the layer a swing owns while the legs keep running */
const UPPER = /^(spine_01x|neckx|headx|shoulder[lr]|arm_|forearm_|hand[lr]|index|middle|ring|pinky|thumb)/;
/** run faster than this (m/s) and a swing plays on the upper body only */
const MOVING_SWING = 1.6;
/** step-in distance (m) of each standing swing A, B, C and the chop: carries the body into the strike */
const LUNGE = [0.75, 0.85, 1.25, 0.15];
const CLIPS = ['idle-sword', 'walk', 'jog', 'sprint', 'jump-start', 'jump-air', 'jump-land', 'roll',
  'sword-regular-a', 'sword-regular-a-rec', 'sword-regular-b', 'sword-regular-b-rec', 'sword-regular-c', 'chop-tree'];

const _eye = new THREE.Vector3();

/** clip time window where the blade tip moves fast (the damaging arc) and the time of peak speed */
interface Arc { t0: number; t1: number; peak: number }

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
    if (src.name === 'cloak_mat') { m.removeFromParent(); m.geometry.dispose(); continue; } // no cloak (art direction)
    if (!mats.has(src)) mats.set(src, painterlyFromLoaded(src, { rim: 0.5, crisp: 1, rimColor: 0xcfe3ff, emissiveScale: 0.15, ink: true, nearFade: false }));
    m.material = mats.get(src)!;
    m.castShadow = m.receiveShadow = true;
    if (m.isSkinnedMesh) { m.frustumCulled = false; skeleton = m.skeleton; } // bind-pose bounds don't follow the animation
  }

  // sword socket: the default node pose is an action pose with the sword already in the fist
  const handR = find(/^handr_/), headBone = find(/^headx_/), sword = find(/^sword/);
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
  // non-sword clips: hold the sword hand in the idle-sword grip (runner fists swing the blade through the torso)
  for (const c of ['walk', 'jog', 'sprint', 'jump-start', 'jump-air', 'jump-land', 'roll']) {
    clip[c].tracks = clip[c].tracks.map((t) => GRIP.test(t.name) || (c === 'roll' && ARM.test(t.name))
      ? new THREE.QuaternionKeyframeTrack(t.name, [0], clip['idle-sword'].tracks.find((k) => k.name === t.name)!.values.slice(0, 4))
      : t);
  }
  const half = (c: THREE.AnimationClip, upper: boolean) =>
    new THREE.AnimationClip(`${c.name}${upper ? '^' : '_'}`, c.duration, c.tracks.filter((t) => UPPER.test(t.name) === upper));

  const object = new THREE.Group();
  object.name = 'knight';
  object.add(scene);
  object.scale.setScalar(HEAD_HEIGHT / headBone.getWorldPosition(new THREE.Vector3()).y); // ~0.74

  // --- measure each attack's damaging arc from the blade tip speed (no hand-tuned frame numbers)
  const arcs = new Map<string, Arc>();
  {
    const probe = new THREE.AnimationMixer(scene);
    for (const c of ['sword-regular-a', 'sword-regular-b', 'sword-regular-c', 'chop-tree']) {
      const a = probe.clipAction(clip[c]).play();
      const pts: THREE.Vector3[] = [];
      for (let t = 0; t <= clip[c].duration - FRAME; t += 1 / 60) { // skip the junk loop-closure key (b peaks there at 185 m/s)
        a.time = t; probe.update(0); object.updateMatrixWorld(true);
        pts.push(sword.localToWorld(tipLocal.clone()));
      }
      a.stop();
      const sp = pts.slice(1).map((p, k) => p.distanceTo(pts[k]) * 60);
      const peakI = sp.indexOf(Math.max(...sp)), thr = sp[peakI] * 0.4;
      let i0 = peakI, i1 = peakI;
      while (i0 > 0 && sp[i0 - 1] > thr) i0--;
      while (i1 < sp.length - 1 && sp[i1 + 1] > thr) i1++;
      arcs.set(c, { t0: Math.max(0, i0 - 1) / 60, t1: (i1 + 2) / 60, peak: peakI / 60 });
    }
    probe.stopAllAction();
    probe.uncacheRoot(scene);
  }

  // every action always plays; weights are driven by hand below so per bone they sum to 1
  const mixer = new THREE.AnimationMixer(scene);
  const act = (c: THREE.AnimationClip, once = true) => {
    const a = mixer.clipAction(c);
    if (once) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
    a.weight = 0;
    return a.play();
  };
  const LOCO = ['idle-sword', 'walk', 'jog', 'sprint'];
  // locomotion split in two layers: legs (always theirs unless a full-body move plays) and torso (yields to swings too)
  const locoLo = LOCO.map((c) => act(half(clip[c], false), false));
  const locoUp = LOCO.map((c) => act(half(clip[c], true), false));
  for (const a of [...locoLo.slice(1), ...locoUp.slice(1)]) a.timeScale = 0; // phase-locked below: all cycles start on the left foot
  locoLo[0].timeScale = locoUp[0].timeScale = 1;
  const SW = ['sword-regular-a', 'sword-regular-b', 'sword-regular-c'], REC = ['sword-regular-a-rec', 'sword-regular-b-rec'];
  const swings = { full: SW.map((c) => act(clip[c])), up: SW.map((c) => act(half(clip[c], true))) };
  const recs = { full: REC.map((c) => act(clip[c])), up: REC.map((c) => act(half(clip[c], true))) };
  const chop = act(clip['chop-tree']);
  const jumpStart = act(clip['jump-start']), jumpAir = act(clip['jump-air'], false), land = act(clip['jump-land']), roll = act(clip['roll']);
  const fullBody = new Set([...swings.full, ...recs.full, chop, jumpStart, jumpAir, land, roll]);
  const overlays = [...fullBody, ...swings.up, ...recs.up];
  const actArc = new Map<THREE.AnimationAction, Arc>([[chop, arcs.get('chop-tree')!]]);
  SW.forEach((c, n) => { actArc.set(swings.full[n], arcs.get(c)!); actArc.set(swings.up[n], arcs.get(c)!); });
  const arcOf = (a: THREE.AnimationAction) => actArc.get(a);

  let cur: THREE.AnimationAction | null = null, curEnd = 0; // overlay owning the body, clip time to start its fade-out
  let step = 0, queued = false, air = false, phase = 0, acc = 0, upper = false, strikeId = 0;
  // the blade on screen lags the clip clock by the crossfade (weights ramp over FADE) and the cut's tail plays while
  // the swing hands over to its recovery, so a strike runs on its own clock and stays live FADE past the measured arc
  let strike: { kind: 'swing' | 'chop'; arc: Arc; t: number } | null = null;
  const drive: Drive = { scale: 1, push: 0, face: false };
  const play = (a: THREE.AnimationAction, ts = 1, end = a.getClip().duration - FRAME - FADE * ts) => {
    a.reset().timeScale = ts; // keeps its weight: a re-trigger mid-fade doesn't pop
    cur = a; curEnd = end;
  };
  const set = () => (upper ? swings.up : swings.full);
  const recSet = () => (upper ? recs.up : recs.full);
  const swing = (n: number, speed: number) => {
    upper = speed > MOVING_SWING; // decided per swing: a running slash keeps the legs, a standing one steps in
    step = n; queued = false; strikeId++;
    play(set()[n]);
    strike = { kind: 'swing', arc: arcOf(cur!)!, t: 0 };
  };
  const isSwing = (a: THREE.AnimationAction | null) => a !== null && (swings.full.includes(a) || swings.up.includes(a));
  const isRec = (a: THREE.AnimationAction | null) => a !== null && (recs.full.includes(a) || recs.up.includes(a));
  const next = () => {
    if (isSwing(cur)) {
      if (queued && step < 2) { const s = upper ? MOVING_SWING + 1 : 0; return swing(step + 1, s); }
      if (REC[step]) return play(recSet()[step]); // the recovery is the combo window
    }
    if (cur === jumpStart && air) return play(jumpAir, 1, Infinity);
    cur = null; // fade back to locomotion
  };

  const avatar: Avatar = {
    object,
    twos: false,
    drive,
    update(dt, i) {
      air = i.state === 'air';
      if (i.landed || i.jumped || i.rolled) strike = null;
      if (i.landed) play(land, LAND_TS, LAND_END);
      if (i.jumped) play(jumpStart);
      if (i.rolled) { const ts = ROLL_DOWN / tuning.rollTime; play(roll, ts, ROLL_DOWN + ROLL_RECOVER * ts); }
      if (air && cur !== jumpStart && cur !== jumpAir) play(jumpAir, 1, Infinity); // walked off a ledge
      if (i.attack && i.state === 'ground') {
        if (i.chop && !isSwing(cur) && cur !== chop) { upper = false; strikeId++; play(chop); strike = { kind: 'chop', arc: arcOf(chop)!, t: 0 }; }
        else if (isSwing(cur)) queued = true; // buffer a click during the swing
        else if (cur !== chop) swing(isRec(cur) ? step + 1 : 0, i.speed); // inside the combo window chain, otherwise restart at A
      }

      // overlay weights ramp linearly; per bone, layers + overlays sum to 1
      let full = 0, up = 0;
      for (const a of overlays) {
        a.weight = THREE.MathUtils.clamp(a.weight + (a === cur ? dt : -dt) / FADE, 0, 1);
        if (fullBody.has(a)) full += a.weight; else up += a.weight;
      }
      full = Math.min(full, 1); up = Math.min(up, 1 - full);
      const s = Math.min(i.speed, NATURAL[3]);
      let j = 1;
      while (j < 3 && s > NATURAL[j]) j++;
      const f = (s - NATURAL[j - 1]) / (NATURAL[j] - NATURAL[j - 1]);
      const w = [0, 0, 0, 0];
      w[j - 1] = 1 - f; w[j] = f;
      locoLo.forEach((a, n) => (a.weight = w[n] * (1 - full)));
      locoUp.forEach((a, n) => (a.weight = w[n] * (1 - full - up)));
      // one shared phase for walk/jog/sprint, advanced so the blended stride matches the ground speed
      let wm = 0, v = 0, hz = 0;
      for (let n = 1; n < 4; n++) { wm += w[n]; v += w[n] * NATURAL[n]; hz += w[n] / locoLo[n].getClip().duration; }
      if (wm > 0) phase = (phase + dt * THREE.MathUtils.clamp((i.speed * wm) / v, 0.75, 1.4) * (hz / wm)) % 1;
      for (let n = 1; n < 4; n++) locoLo[n].time = locoUp[n].time = phase * locoLo[n].getClip().duration;

      // root motion for the controller: standing swings plant and lunge, running swings keep most speed
      drive.scale = 1; drive.push = 0; drive.face = false;
      const swingNow = isSwing(cur) || cur === chop;
      if (swingNow && cur) {
        const arc = arcOf(cur)!;
        const n = cur === chop ? 3 : step, t = cur.time;
        drive.face = t < arc.t1;
        if (upper) drive.scale = 0.7;
        else {
          drive.scale = cur === chop ? 0 : 0.12;
          // decelerating push that covers LUNGE[n] metres by the blade's peak speed
          const T = Math.max(arc.peak, 0.12);
          if (t < T) drive.push = (2 * LUNGE[n] / T) * (1 - t / T);
        }
      } else if (isRec(cur) && !upper) drive.scale = 0.5;

      if (strike && (strike.t += dt) > strike.arc.t1 + FADE) strike = null;
      acc += dt;
      const st = this.twos ? Math.floor(acc * 12 + 1e-6) / 12 : acc; // on twos: pose only in 1/12 s steps
      if (st > 0) { mixer.update(st); acc -= st; }
      if (cur && cur.time >= curEnd) next();
    },
    strike() {
      return strike && { id: strikeId, kind: strike.kind, step, active: strike.t >= strike.arc.t0 };
    },
    blade(hilt, tip) {
      hilt.copy(hiltLocal); sword.localToWorld(hilt);
      tip.copy(tipLocal); sword.localToWorld(tip);
    },
    head(out) {
      return headBone.getWorldPosition(out).add(_eye.copy(EYE).applyQuaternion(object.quaternion));
    },
  };
  return avatar;
}
