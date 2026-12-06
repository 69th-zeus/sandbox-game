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
}

export interface Avatar {
  readonly object: THREE.Object3D; // the integrator sets position (feet) and rotation.y (yaw, 0 = +Z) every frame
  twos: boolean;                    // on-twos: pose steps at 12 fps (comic motion); the integrator toggles it with T
  update(dt: number, i: AvatarInput): void;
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
const CLIPS = ['idle-sword', 'walk', 'jog', 'sprint', 'jump-start', 'jump-air', 'jump-land', 'roll',
  'sword-regular-a', 'sword-regular-a-rec', 'sword-regular-b', 'sword-regular-b-rec', 'sword-regular-c'];

const _eye = new THREE.Vector3();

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

  const retarget = createRetargeter(scene, skeleton, rig.scene); // knight + rig still at identity here
  const clip: Record<string, THREE.AnimationClip> = {};
  CLIPS.forEach((c, n) => (clip[c] = retarget(anims[n].animations[0])));
  // non-sword clips: hold the sword hand in the idle-sword grip (runner fists swing the blade through the torso)
  // ponytail: a fixed wrist + fist, not a masked upper-body layer (PLAN §8); swap when attack-while-moving lands
  for (const c of ['walk', 'jog', 'sprint', 'jump-start', 'jump-air', 'jump-land', 'roll']) {
    clip[c].tracks = clip[c].tracks.map((t) => GRIP.test(t.name) || (c === 'roll' && ARM.test(t.name))
      ? new THREE.QuaternionKeyframeTrack(t.name, [0], clip['idle-sword'].tracks.find((k) => k.name === t.name)!.values.slice(0, 4))
      : t);
  }

  const object = new THREE.Group();
  object.name = 'knight';
  object.add(scene);
  object.scale.setScalar(HEAD_HEIGHT / headBone.getWorldPosition(new THREE.Vector3()).y); // ~0.74

  // every action always plays; weights are driven by hand below so they always sum to 1
  const mixer = new THREE.AnimationMixer(scene);
  const act = (c: string, once = true) => {
    const a = mixer.clipAction(clip[c]);
    if (once) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
    a.weight = 0;
    return a.play();
  };
  const loco = [act('idle-sword', false), act('walk', false), act('jog', false), act('sprint', false)];
  for (const a of loco.slice(1)) a.timeScale = 0; // phase-locked below: all three cycles start on the left foot
  const swings = [act('sword-regular-a'), act('sword-regular-b'), act('sword-regular-c')];
  const recs = [act('sword-regular-a-rec'), act('sword-regular-b-rec')];
  const jumpStart = act('jump-start'), jumpAir = act('jump-air', false), land = act('jump-land'), roll = act('roll');
  const overlays = [...swings, ...recs, jumpStart, jumpAir, land, roll];

  let cur: THREE.AnimationAction | null = null, curEnd = 0; // overlay owning the body, clip time to start its fade-out
  let step = 0, queued = false, air = false, phase = 0, acc = 0;
  const play = (a: THREE.AnimationAction, ts = 1, end = a.getClip().duration - FRAME - FADE * ts) => {
    a.reset().timeScale = ts; // keeps its weight: a re-trigger mid-fade doesn't pop
    cur = a; curEnd = end;
  };
  const swing = (n: number) => { step = n; queued = false; play(swings[n]); };
  const next = () => {
    if (cur === swings[step]) {
      if (queued && step < 2) return swing(step + 1);
      if (recs[step]) return play(recs[step]); // the recovery is the combo window
    }
    if (cur === jumpStart && air) return play(jumpAir, 1, Infinity);
    cur = null; // fade back to locomotion
  };

  const avatar: Avatar = {
    object,
    twos: false,
    update(dt, i) {
      air = i.state === 'air';
      if (i.landed) play(land, LAND_TS, LAND_END);
      if (i.jumped) play(jumpStart);
      if (i.rolled) { const ts = ROLL_DOWN / tuning.rollTime; play(roll, ts, ROLL_DOWN + ROLL_RECOVER * ts); }
      if (air && cur !== jumpStart && cur !== jumpAir) play(jumpAir, 1, Infinity); // walked off a ledge
      if (i.attack && i.state === 'ground') {
        if (cur === swings[step]) queued = true; // buffer a click during the swing
        else swing(cur === recs[step] ? step + 1 : 0); // inside the combo window chain, otherwise restart at A
      }

      // overlay weights ramp linearly (sum stays <= 1), locomotion gets the rest
      let o = 0;
      for (const a of overlays) { a.weight = THREE.MathUtils.clamp(a.weight + (a === cur ? dt : -dt) / FADE, 0, 1); o += a.weight; }
      const s = Math.min(i.speed, NATURAL[3]);
      let j = 1;
      while (j < 3 && s > NATURAL[j]) j++;
      const f = (s - NATURAL[j - 1]) / (NATURAL[j] - NATURAL[j - 1]);
      const w = [0, 0, 0, 0];
      w[j - 1] = 1 - f; w[j] = f;
      loco.forEach((a, n) => (a.weight = w[n] * (1 - o)));
      // one shared phase for walk/jog/sprint, advanced so the blended stride matches the ground speed
      let wm = 0, v = 0, hz = 0;
      for (let n = 1; n < 4; n++) { wm += w[n]; v += w[n] * NATURAL[n]; hz += w[n] / loco[n].getClip().duration; }
      if (wm > 0) phase = (phase + dt * THREE.MathUtils.clamp((i.speed * wm) / v, 0.75, 1.4) * (hz / wm)) % 1;
      for (let n = 1; n < 4; n++) loco[n].time = phase * loco[n].getClip().duration;

      acc += dt;
      const st = this.twos ? Math.floor(acc * 12 + 1e-6) / 12 : acc; // on twos: pose only in 1/12 s steps
      if (st > 0) { mixer.update(st); acc -= st; }
      if (cur && cur.time >= curEnd) next();
    },
    head(out) {
      return headBone.getWorldPosition(out).add(_eye.copy(EYE).applyQuaternion(object.quaternion));
    },
  };
  return avatar;
}
