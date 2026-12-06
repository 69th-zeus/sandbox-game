import * as THREE from 'three/webgpu';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { rng } from './height';
import { loadGLTF } from '../assets';
import { painterlyFromLoaded } from '../painterly/material';

export interface WildlifeOptions {
  seed: number;
  ground: (x: number, z: number) => number;   // terrain height
  perches: THREE.Vector3[];                    // world points crows can sit on (stumps, logs, ruin tops, ground spots); may be empty
  herds: THREE.Vector2[];                      // clearing centres (x, z) for deer; may be empty
  player: THREE.Vector3;                       // live reference to the knight's feet, read every update
  free?: (x: number, z: number) => boolean;    // true where a ground spot is clear of structures; omit to accept all
}
export interface Wildlife { update(time: number, dt: number, camera: THREE.PerspectiveCamera): void; alarm(pos: THREE.Vector3, radius: number): void; dispose(): void; readonly group: THREE.Group }

const HIDE = 110, FULL_RATE = 30, SLOW_RATE = 80, SHADOW = 25; // m from the camera
const FADE = 0.25; // s, crossfade between clips
const CROW_SCARE = 7, DEER_SCARE = 14, FLEE_DIST = 40, WANDER = 10, ROAM = 35; // m
const FLY = 3.5; // s on the take-off curve; then glide on until out of sight
/** ponytail: deer stay inside |x|,|z| < BOUND, which assumes main.ts SIZE = 160; pass the world size in if that changes */
const BOUND = 72;

// ---------------------------------------------------------------- species (prepared once per session, cloned per animal)

interface Gaits { speed: Record<string, number>; start: number } // m/s per moving role at the normalised scale; 'start' clip length
interface Species {
  template: THREE.Object3D; // wrapper: scaled, faces +Z, feet at y = 0, centred in x/z
  clips: Record<string, THREE.AnimationClip>;
  gaits: Gaits;
  radius: number; // culling sphere around the feet, m
  length: number; // posed nose to tail, m
}

/** posed-bbox target: crow beak to tail; elk to the antler tips (1.5 m at the withers); doe to the ears (0.95 m at the withers) */
const SPECIES = {
  crow: { path: 'creatures/crow.glb', size: 0.45, byLength: true },
  elk: { path: 'creatures/elk.glb', size: 2.4, byLength: false },
  doe: { path: 'creatures/doe.glb', size: 1.2, byLength: false },
};
/** deer clip per role; regexes so small naming differences between exports don't break */
const DEER_CLIPS: Record<string, RegExp> = {
  graze: /^stand_?eating/i, idle: /^stand_?breathing/i, slow: /^walk_?slow$/i, walk: /^walk$/i,
  trot: /^trot$/i, sprint: /^sprint$/i, start: /^trans_?stand_?to_?sprint$/i,
};
const MOVING = new Set(['slow', 'walk', 'trot', 'sprint', 'start']); // root motion stripped, ground speed measured
const ONCE = new Set(['start', 'takeoff']);

function deerClips(all: THREE.AnimationClip[]) {
  const out: Record<string, THREE.AnimationClip> = {};
  for (const [role, re] of Object.entries(DEER_CLIPS)) {
    const c = all.find((a) => re.test(a.name));
    if (c) out[role] = c.clone(); // the cached glTF's clips stay untouched
    else if (role !== 'start') throw new Error(`wildlife: no ${re} clip`);
  }
  return out;
}

/**
 * The crow ships one 10.5 s take ("root|TakeOff"), segmented by sampling its bones offline: 0-6.72 s perched (look
 * around, peck, look again; first and last frames match within 0.4 deg, so it loops), 6.72-9.88 s wings open, ~4 beats,
 * glide; 9.88-10.52 s folds back (unused). ponytail: hard-coded times, re-measure if the crow is re-exported.
 */
function crowClips(all: THREE.AnimationClip[]) {
  const c = all.find((a) => /takeoff/i.test(a.name)) ?? all[0];
  return { idle: resample(c, 'idle', 0, 6.72), takeoff: resample(c, 'takeoff', 6.72, 9.88) };
}

/** [t0, t1] of a clip resampled at 30 fps (AnimationUtils.subclip drops the in-between boundary values of sparse tracks) */
function resample(clip: THREE.AnimationClip, name: string, t0: number, t1: number) {
  const n = Math.round((t1 - t0) * 30) + 1;
  const times = Float32Array.from({ length: n }, (_, i) => (i * (t1 - t0)) / (n - 1));
  const tracks = clip.tracks.map((t) => {
    const it = (t as unknown as { createInterpolant(): THREE.Interpolant }).createInterpolant();
    const k = t.getValueSize(), values = new Float32Array(n * k);
    times.forEach((s, i) => values.set(it.evaluate(t0 + s), i * k));
    return new (t.constructor as typeof THREE.KeyframeTrack)(t.name, times, values);
  });
  return new THREE.AnimationClip(name, t1 - t0, tracks).optimize();
}

/** Remove a loop's net root travel (keeps the bob) and return its ground speed in `root` units per second. */
function stripRootMotion(clip: THREE.AnimationClip, root: THREE.Object3D) {
  let best: THREE.KeyframeTrack | undefined, most = 0;
  for (const t of clip.tracks) {
    if (!t.name.endsWith('.position')) continue;
    const v = t.values, n = v.length, d = Math.hypot(v[n - 3] - v[0], v[n - 2] - v[1], v[n - 1] - v[2]);
    if (d > most) { most = d; best = t; }
  }
  const ts = best?.times;
  if (!best || !ts || ts.length < 2) return 0;
  const v = best.values, n = v.length, span = ts[ts.length - 1] - ts[0];
  const d = [v[n - 3] - v[0], v[n - 2] - v[1], v[n - 1] - v[2]];
  const parent = root.getObjectByName(THREE.PropertyBinding.parseTrackName(best.name).nodeName)!.parent!;
  const w = parent.localToWorld(new THREE.Vector3(v[n - 3], v[n - 2], v[n - 1])).sub(parent.localToWorld(new THREE.Vector3(v[0], v[1], v[2])));
  for (let i = 0; i < ts.length; i++) {
    const f = (ts[i] - ts[0]) / span;
    for (let j = 0; j < 3; j++) v[3 * i + j] -= d[j] * f;
  }
  return Math.hypot(w.x, w.z) / span;
}

const prepared = new Map<string, Promise<Species>>();
function species(kind: keyof typeof SPECIES) {
  let p = prepared.get(kind);
  if (!p) prepared.set(kind, (p = prepare(kind)));
  return p;
}

async function prepare(kind: keyof typeof SPECIES): Promise<Species> {
  const { path, size: target, byLength } = SPECIES[kind];
  const gltf = await loadGLTF(path);
  const inner = cloneSkinned(gltf.scene);
  const bones: THREE.Object3D[] = [], mats = new Map<THREE.Material, THREE.Material>();
  inner.traverse((o) => {
    if ((o as THREE.Bone).isBone) bones.push(o);
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    const src = m.material as THREE.Material;
    if (!mats.has(src)) mats.set(src, painterlyFromLoaded(src, { rim: 0.15, ink: true }));
    m.material = mats.get(src)!; // shared by every clone
    m.frustumCulled = false; // bind-pose bounds don't follow the animation: update() culls by its own sphere
    m.receiveShadow = true;
  });
  const names = new Set(bones.map((b) => b.name));
  const clips: Record<string, THREE.AnimationClip> = kind === 'crow' ? crowClips(gltf.animations) : deerClips(gltf.animations);
  inner.updateMatrixWorld(true);
  const speed: Record<string, number> = {};
  for (const [role, c] of Object.entries(clips)) {
    // bones only: the doe's Walk also keys its "Doe_Animated" node, flipping the whole deer upside down and backwards
    c.tracks = c.tracks.filter((t) => names.has(THREE.PropertyBinding.parseTrackName(t.name).nodeName));
    if (MOVING.has(role)) speed[role] = stripRootMotion(c, inner);
  }

  // measure the posed mesh (bind poses are T-poses: the crow's wings are spread)
  const mixer = new THREE.AnimationMixer(inner);
  mixer.clipAction(clips.idle).play();
  mixer.update(0);
  inner.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(inner, true), size = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3());
  // facing: the long horizontal bbox axis is the body, the head bone says which end is the front. All three face +Z today.
  const head = bones.find((b) => /head/i.test(b.name))?.getWorldPosition(new THREE.Vector3()) ?? c.clone().setZ(box.max.z);
  mixer.stopAllAction();
  mixer.uncacheRoot(inner);
  const k = target / (byLength ? Math.max(size.x, size.z) : size.y);
  inner.rotation.y = size.x > size.z ? -Math.sign(head.x - c.x) * Math.PI / 2 : head.z < c.z ? Math.PI : 0;
  inner.scale.multiplyScalar(k);
  inner.updateMatrix();
  box.applyMatrix4(inner.matrix).getCenter(c); // quarter turns keep the box exact
  box.getSize(size);
  inner.position.set(-c.x, -box.min.y, -c.z);
  const template = new THREE.Group();
  template.add(inner);
  for (const r in speed) speed[r] *= k;
  return { template, clips, gaits: { speed, start: clips.start?.duration ?? 0 }, radius: Math.max(1, size.length()), length: Math.max(size.x, size.z) };
}

// ---------------------------------------------------------------- deer brain (pure: no scene access, see devCheck)

type DeerState = 'graze' | 'idle' | 'walk' | 'flee' | 'calm';
interface Brain { x: number; z: number; yaw: number; speed: number; state: DeerState; t: number; dur: number; tx: number; tz: number; fx: number; fz: number; fled: number }

const brain = (x: number, z: number, yaw: number, state: DeerState, dur: number): Brain =>
  ({ x, z, yaw, speed: 0, state, t: 0, dur, tx: x, tz: z, fx: 0, fz: 1, fled: 0 });
const enter = (b: Brain, state: DeerState, dur: number) => { b.state = state; b.t = 0; b.dur = dur; };
const wrap = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
const clampB = (v: number) => THREE.MathUtils.clamp(v, -BOUND, BOUND);

/** Escape heading (unit x, z) from threat s: away from it, pulled toward the herd's own escape line (centre c) so the group bolts together. */
export function fleeDir(x: number, z: number, cx: number, cz: number, sx: number, sz: number, yaw: number): [number, number] {
  const ax = x - sx, az = z - sz, la = Math.hypot(ax, az), gx = cx - sx, gz = cz - sz, lg = Math.hypot(gx, gz);
  let dx = (la > 1e-3 ? ax / la : 0) + (lg > 1e-3 ? gx / lg : 0), dz = (la > 1e-3 ? az / la : 0) + (lg > 1e-3 ? gz / lg : 0);
  const l = Math.hypot(dx, dz);
  if (l < 1e-3) { dx = Math.sin(yaw); dz = Math.cos(yaw); return [dx, dz]; } // threat on top of it: run where it faces
  return [dx / l, dz / l];
}

function startle(b: Brain, cx: number, cz: number, sx: number, sz: number) {
  [b.fx, b.fz] = fleeDir(b.x, b.z, cx, cz, sx, sz, b.yaw);
  enter(b, 'flee', 8);
  b.fled = 0;
}

/** One deer step around herd centre (cx, cz): transitions, steering, speed. Returns the clip role to show. */
function think(b: Brain, dt: number, cx: number, cz: number, g: Gaits, r: () => number): string {
  b.t += dt;
  let role: string = b.state, turn = 1.5, wx = Math.sin(b.yaw), wz = Math.cos(b.yaw);
  if (b.state === 'graze' || b.state === 'idle') {
    if (b.t > b.dur) {
      const p = r();
      if (p < 0.45) {
        const a = r() * 2 * Math.PI, d = WANDER * Math.sqrt(r());
        b.tx = clampB(cx + Math.sin(a) * d); b.tz = clampB(cz + Math.cos(a) * d);
        enter(b, 'walk', 20);
      } else if (p < 0.8) enter(b, 'graze', 6 + 8 * r());
      else enter(b, 'idle', 3 + 4 * r());
    }
  } else if (b.state === 'walk') {
    role = 'slow'; wx = b.tx - b.x; wz = b.tz - b.z;
    if (Math.hypot(wx, wz) < 0.8 || b.t > b.dur) enter(b, 'graze', 6 + 8 * r());
  } else {
    // flee, then calm: keep running along the escape heading, bouncing off the world edge
    if (Math.abs(b.x) > BOUND && b.x * b.fx > 0) b.fx = -b.fx;
    if (Math.abs(b.z) > BOUND && b.z * b.fz > 0) b.fz = -b.fz;
    wx = b.fx; wz = b.fz;
    if (b.state === 'flee') {
      role = b.t < g.start ? 'start' : 'sprint'; turn = 3.5;
      b.fled += b.speed * dt;
      if (b.fled > FLEE_DIST || b.t > b.dur) enter(b, 'calm', 3.5);
    } else {
      role = b.t < 1.5 ? 'trot' : 'walk'; turn = 2;
      if (b.t > b.dur) enter(b, 'idle', 4 + 4 * r());
    }
  }
  const err = wrap(Math.atan2(wx, wz) - b.yaw);
  const v = (g.speed[role] ?? 0) * Math.max(0.25, Math.cos(err)); // slow down to turn: no orbiting a close target
  b.speed += (v - b.speed) * Math.min(1, dt * (v < b.speed ? 5 : 2.5));
  if (b.speed > 0.05) {
    b.yaw = wrap(b.yaw + THREE.MathUtils.clamp(err, -turn * dt, turn * dt));
    b.x += Math.sin(b.yaw) * b.speed * dt;
    b.z += Math.cos(b.yaw) * b.speed * dt;
  }
  return role;
}

/** Crow escape curve (quadratic bezier p0 -> p1 -> p2): steep climb away from the threat, then levels off banking to one side. */
export function flightPath(p0: THREE.Vector3, threat: THREE.Vector3, r: () => number, p1: THREE.Vector3, p2: THREE.Vector3) {
  const dx = p0.x - threat.x, dz = p0.z - threat.z;
  const a = (Math.hypot(dx, dz) > 1e-3 ? Math.atan2(dx, dz) : r() * 2 * Math.PI) + (r() - 0.5) * 1.2; // +-34 deg off the escape line
  const ux = Math.sin(a), uz = Math.cos(a), side = (r() < 0.5 ? -1 : 1) * (4 + 4 * r());
  p1.set(p0.x + ux * 8 - uz * side * 0.5, p0.y + 7, p0.z + uz * 8 + ux * side * 0.5);
  p2.set(p0.x + ux * 30 - uz * side, p0.y + 12, p0.z + uz * 30 + ux * side);
}

// ---------------------------------------------------------------- runtime

interface Animal {
  obj: THREE.Object3D; mixer: THREE.AnimationMixer; sp: Species; meshes: THREE.Mesh[];
  acts: Record<string, THREE.AnimationAction>; cur: THREE.AnimationAction | null; acc: number; shadow: boolean; alive: boolean;
}
interface Deer extends Animal { b: Brain }
interface Herd { deer: Deer[]; hx: number; hz: number; cx: number; cz: number; sep: number }
interface Crow extends Animal {
  state: 'perch' | 'fly' | 'gone'; t: number; wake: number; threat: THREE.Vector3; spot: number;
  p0: THREE.Vector3; p1: THREE.Vector3; p2: THREE.Vector3; vel: THREE.Vector3;
}

function play(a: Animal, role: string, fade = FADE) {
  const next = a.acts[role];
  if (next === a.cur) return next;
  next.reset().timeScale = 1;
  if (ONCE.has(role)) { next.setLoop(THREE.LoopOnce, 1); next.clampWhenFinished = true; }
  next.play();
  if (a.cur) { if (fade > 0) next.crossFadeFrom(a.cur, fade, false); else a.cur.stop(); }
  a.cur = next;
  return next;
}

const shuffle = <T>(a: T[], r: () => number) => {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

const _cam = new THREE.Vector3(), _v = new THREE.Vector3(), _pm = new THREE.Matrix4(), _sphere = new THREE.Sphere(), _frustum = new THREE.Frustum();

/**
 * Crows on perches that flush when the knight comes close, and elk / doe herds that graze, wander and bolt.
 * Seeded; rebuild with a new seed after dispose(). Prepared species (materials, clips) are cached for the session.
 */
export async function buildWildlife(scene: THREE.Scene, o: WildlifeOptions): Promise<Wildlife> {
  const r = rng(o.seed + 4049);
  const group = new THREE.Group();
  group.name = 'wildlife';
  const all: Animal[] = [], herds: Herd[] = [], crows: Crow[] = [];

  // up to three herds: an elk group (1-2 bulls) on one clearing, doe groups (2-3) on others; a lone clearing is 60% doe
  const centres = shuffle(o.herds.map((h) => h.clone()), r).slice(0, 3);
  const kinds = centres.map((_, i) => (i === 0 && !(centres.length === 1 && r() < 0.6) ? 'elk' : 'doe'));
  const [crowSp, elkSp, doeSp] = await Promise.all([
    species('crow'), kinds.includes('elk') ? species('elk') : null, kinds.includes('doe') ? species('doe') : null,
  ]);

  const spawn = (sp: Species): Animal => {
    const obj = cloneSkinned(sp.template);
    obj.rotation.order = 'YXZ'; // yaw, then pitch in the yawed frame
    const meshes: THREE.Mesh[] = [];
    obj.traverse((m) => { if ((m as THREE.Mesh).isMesh) meshes.push(m as THREE.Mesh); });
    group.add(obj);
    const a: Animal = { obj, mixer: new THREE.AnimationMixer(obj), sp, meshes, acts: {}, cur: null, acc: 0, shadow: false, alive: true };
    for (const role in sp.clips) a.acts[role] = a.mixer.clipAction(sp.clips[role]); // at load, not on the first flee / take-off
    all.push(a);
    return a;
  };

  // --- deer
  const placeDeer = (d: Deer) => {
    const b = d.b, s = Math.sin(b.yaw), c = Math.cos(b.yaw), h = d.sp.length * 0.3; // ~ fore / hind hooves
    const hf = o.ground(b.x + s * h, b.z + c * h), hb = o.ground(b.x - s * h, b.z - c * h);
    d.obj.position.set(b.x, (hf + hb) / 2, b.z);
    d.obj.rotation.set(Math.atan2(hb - hf, 2 * h), b.yaw, 0); // pitch with the slope
  };
  const startleHerd = (g: Herd, sx: number, sz: number) => {
    let cx = 0, cz = 0;
    for (const d of g.deer) { cx += d.b.x / g.deer.length; cz += d.b.z / g.deer.length; }
    for (const d of g.deer) if (d.b.state !== 'flee') startle(d.b, cx, cz, sx, sz);
    // the herd settles where it ran to (within ROAM of home), not back beside the threat
    const [fx, fz] = fleeDir(cx, cz, cx, cz, sx, sz, g.deer[0].b.yaw);
    const off = new THREE.Vector2(cx + fx * FLEE_DIST - g.hx, cz + fz * FLEE_DIST - g.hz).clampLength(0, ROAM);
    g.cx = clampB(g.hx + off.x); g.cz = clampB(g.hz + off.y);
  };
  centres.forEach((c, i) => {
    const elk = kinds[i] === 'elk', sp = (elk ? elkSp : doeSp)!;
    const g: Herd = { deer: [], hx: c.x, hz: c.y, cx: c.x, cz: c.y, sep: sp.length * 0.55 };
    const n = (elk ? 1 : 2) + (r() < 0.5 ? 1 : 0);
    for (let k = 0; k < n; k++) {
      const a = r() * 2 * Math.PI, d = 4 * Math.sqrt(r());
      const b = brain(c.x + Math.sin(a) * d, c.y + Math.cos(a) * d, r() * 2 * Math.PI, r() < 0.6 ? 'graze' : 'idle', 2 + 10 * r());
      const deer: Deer = Object.assign(spawn(sp), { b });
      const act = play(deer, b.state, 0);
      act.time = r() * act.getClip().duration; // out of step with each other
      deer.mixer.update(0);
      placeDeer(deer);
      g.deer.push(deer);
    }
    herds.push(g);
  });

  // --- crows: real perches first, topped up with ground spots near them (or around the origin when there are none)
  const spots = o.perches.map((p) => p.clone());
  for (let k = 0; spots.length < 10 && k < 200; k++) { // ponytail: rejection sampling; fewer than 10 spots is fine
    const base = o.perches.length ? o.perches[Math.floor(r() * o.perches.length)] : null;
    const a = r() * 2 * Math.PI, d = base ? 1 + 2 * r() : 10 + 30 * Math.sqrt(r());
    const x = (base?.x ?? 0) + Math.sin(a) * d, z = (base?.z ?? 0) + Math.cos(a) * d;
    if (o.free && !o.free(x, z)) continue;
    spots.push(new THREE.Vector3(x, o.ground(x, z), z));
  }
  const occupied = new Set<number>();
  const perch = (c: Crow, i: number) => {
    c.state = 'perch'; c.alive = true; c.spot = i; c.wake = 0;
    occupied.add(i);
    c.obj.position.copy(spots[i]);
    c.obj.rotation.set(0, r() * 2 * Math.PI, 0);
    const act = play(c, 'idle', 0);
    act.time = r() * act.getClip().duration;
    act.timeScale = 0.85 + 0.3 * r();
    c.mixer.update(0);
  };
  const takeoff = (c: Crow, from: THREE.Vector3) => {
    c.state = 'fly'; c.t = 0; c.wake = 0; c.vel.set(0, 0, 0);
    occupied.delete(c.spot);
    flightPath(c.p0.copy(c.obj.position), from, r, c.p1, c.p2);
    play(c, 'takeoff', 0.15).timeScale = c.sp.clips.takeoff.duration / FLY;
    // neighbours flush a beat later
    for (const n of crows) if (n.state === 'perch' && n.wake <= 0 && n.obj.position.distanceTo(c.p0) < 8) { n.wake = 0.1 + 0.4 * r(); n.threat.copy(from); }
  };
  const respawn = (c: Crow) => {
    for (let k = 0; k < 8; k++) { // a few random tries, out of view and away from the knight; else try again in 3 s
      const i = Math.floor(r() * spots.length);
      if ((i === c.spot && spots.length > 1) || occupied.has(i)) continue;
      if (_frustum.intersectsSphere(_sphere.set(spots[i], 1)) || spots[i].distanceTo(o.player) < 15) continue;
      return perch(c, i);
    }
    c.t = 3;
  };
  const stepCrow = (c: Crow, dt: number) => {
    const p = c.obj.position;
    if (c.state === 'perch') {
      if (c.wake > 0 && (c.wake -= dt) <= 0) takeoff(c, c.threat);
      else if (p.distanceTo(o.player) < CROW_SCARE) takeoff(c, o.player);
      return;
    }
    if (c.state === 'gone') { if ((c.t -= dt) <= 0) respawn(c); return; }
    c.t += dt;
    if (c.t < FLY) {
      const u = c.t / FLY, s = u * (0.7 + 0.3 * u), k = 1 - s; // ~4 m/s off the perch, ~16 m/s at the end of the curve
      _v.copy(c.p0).multiplyScalar(k * k).addScaledVector(c.p1, 2 * k * s).addScaledVector(c.p2, s * s);
      if (dt > 0) c.vel.subVectors(_v, p).divideScalar(dt);
      p.copy(_v);
    } else {
      p.addScaledVector(c.vel, dt); // glide on (the take-off clip holds its glide pose)
      if (!c.obj.visible || p.distanceTo(_cam) > 60 || c.t > FLY + 6) { c.state = 'gone'; c.alive = false; c.t = 40 + 50 * r(); return; }
    }
    const h = Math.hypot(c.vel.x, c.vel.z);
    if (h > 0.2) c.obj.rotation.set(-0.5 * Math.atan2(c.vel.y, h), Math.atan2(c.vel.x, c.vel.z), 0);
  };
  const order = shuffle(spots.map((_, i) => i), r), nCrows = Math.min(spots.length, 4 + Math.floor(r() * 5));
  for (let k = 0; k < nCrows; k++) {
    const c: Crow = Object.assign(spawn(crowSp), {
      state: 'perch' as const, t: 0, wake: 0, threat: new THREE.Vector3(), spot: -1,
      p0: new THREE.Vector3(), p1: new THREE.Vector3(), p2: new THREE.Vector3(), vel: new THREE.Vector3(),
    });
    crows.push(c);
    perch(c, order[k]);
  }

  /** visibility, shadow casting and mixer rate by camera distance */
  const lod = (a: Animal, dt: number) => {
    const p = a.obj.position, dist = p.distanceTo(_cam);
    a.obj.visible = a.alive && dist < HIDE && _frustum.intersectsSphere(_sphere.set(p, a.sp.radius));
    const sh = dist < SHADOW;
    if (sh !== a.shadow) { a.shadow = sh; for (const m of a.meshes) m.castShadow = sh; }
    // ponytail: off-screen animals freeze (a crow flushed off-screen may show a stale frame for a moment when it enters view)
    a.acc = Math.min(a.acc + dt, 0.25);
    const step = !a.obj.visible || dist > SLOW_RATE ? Infinity : dist < FULL_RATE ? 0 : 1 / 15;
    if (a.acc >= step) { a.mixer.update(a.acc); a.acc = 0; }
  };

  scene.add(group);
  return {
    group,
    update(_time, dt, camera) {
      dt = Math.min(dt, 0.1);
      _frustum.setFromProjectionMatrix(_pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem, camera.reversedDepth);
      _cam.setFromMatrixPosition(camera.matrixWorld);
      const pl = o.player;
      for (const g of herds) {
        if (g.deer.some((d) => d.b.state !== 'flee' && Math.hypot(d.b.x - pl.x, d.b.z - pl.z) < DEER_SCARE)) startleHerd(g, pl.x, pl.z);
        for (const d of g.deer) {
          const role = think(d.b, dt, g.cx, g.cz, d.sp.gaits, r), act = play(d, role);
          if (MOVING.has(role) && role !== 'start') act.timeScale = THREE.MathUtils.clamp(d.b.speed / d.sp.gaits.speed[role], 0.5, 1.5); // feet match the ground
        }
        for (let i = 0; i < g.deer.length; i++) for (let j = i + 1; j < g.deer.length; j++) { // keep herd mates apart
          const a = g.deer[i].b, b = g.deer[j].b, dx = b.x - a.x, dz = b.z - a.z, d = Math.hypot(dx, dz);
          if (d < g.sep && d > 1e-4) { const f = (g.sep - d) / (2 * d); a.x -= dx * f; a.z -= dz * f; b.x += dx * f; b.z += dz * f; }
        }
        for (const d of g.deer) placeDeer(d);
      }
      for (const c of crows) stepCrow(c, dt);
      for (const a of all) lod(a, dt);
    },
    alarm(pos, radius) {
      for (const c of crows) if (c.state === 'perch' && c.obj.position.distanceTo(pos) < radius) takeoff(c, pos);
      for (const g of herds) if (g.deer.some((d) => Math.hypot(d.b.x - pos.x, d.b.z - pos.z) < radius)) startleHerd(g, pos.x, pos.z);
    },
    dispose() {
      group.removeFromParent();
      for (const a of all) {
        a.mixer.stopAllAction(); a.mixer.uncacheRoot(a.obj);
        for (const m of a.meshes) m.dispose(); // frees this mesh's RenderObjects; species geometry / materials stay cached for the next seed
      }
    },
  };
}

/** Asserts on the pure logic (flee heading, deer state machine, wander range, world edge, crow escape curve). Throws on failure. */
export function devCheck() {
  const ok = (c: boolean, m: string) => { if (!c) throw new Error(`wildlife devCheck: ${m}`); };
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
  let [fx, fz] = fleeDir(10, 0, 10, 0, 0, 0, 0);
  ok(near(fx, 1) && near(fz, 0), 'flee straight away from the threat');
  [fx, fz] = fleeDir(0, 5, 5, 0, 0, 0, 0);
  ok(near(fx, fz) && near(Math.hypot(fx, fz), 1), 'own and herd escape lines blend');
  [fx, fz] = fleeDir(3, 3, 3, 3, 3, 3, Math.PI / 2);
  ok(near(fx, 1) && near(fz, 0), 'threat on top of the deer: run where it faces');
  ok(near(wrap(1.5 * Math.PI), -0.5 * Math.PI) && near(wrap(-0.25 * Math.PI), -0.25 * Math.PI), 'wrap');

  const g: Gaits = { speed: { slow: 1.2, walk: 1.7, trot: 7.8, sprint: 16.8, start: 1.9 }, start: 0.33 };
  const r = rng(7), dt = 1 / 30;
  // grazing at the origin, facing a threat 10 m west: wheels round, bolts east ~40 m, calms, idles
  const b = brain(0, 0, -Math.PI / 2, 'graze', 100);
  startle(b, 0, 0, -10, 0);
  const roles: string[] = [];
  let xCalm = NaN;
  for (let t = 0; t < 20 && b.state !== 'idle'; t += dt) {
    const role = think(b, dt, 0, 0, g, r);
    if (roles[roles.length - 1] !== role) roles.push(role);
    if (b.state === 'calm' && Number.isNaN(xCalm)) xCalm = b.x;
  }
  ok(roles.join() === 'start,sprint,trot,walk' && b.state === 'idle', `flee sequence ${roles.join()} -> ${b.state}`);
  ok(xCalm > 30 && Math.abs(b.z) < 10, `fled east (${xCalm.toFixed(1)}, ${b.z.toFixed(1)})`);
  for (let t = 0; t < 2; t += dt) think(b, dt, 0, 0, g, r);
  ok(b.state === 'idle' && b.speed < 0.05, 'stands still once calm');
  // undisturbed: cycles graze / idle / walk and stays near the herd centre
  const w = brain(0, 0, 0, 'idle', 0), seen = new Set<string>();
  let far = 0;
  for (let t = 0; t < 600; t += dt) { think(w, dt, 0, 0, g, r); far = Math.max(far, Math.hypot(w.x, w.z)); seen.add(w.state); }
  ok(far < WANDER + 1.5 && seen.has('walk') && seen.has('graze') && seen.has('idle'), `wander ${[...seen].join()} within ${far.toFixed(1)} m`);
  // fleeing into the world edge turns back
  const e = brain(BOUND - 2, 0, Math.PI / 2, 'graze', 100);
  startle(e, e.x, 0, e.x - 10, 0);
  let maxX = 0;
  for (let t = 0; t < 10 && e.state === 'flee'; t += dt) { think(e, dt, 0, 0, g, r); maxX = Math.max(maxX, e.x); }
  ok(maxX < BOUND + 12 && e.x < maxX, `edge bounce (max x ${maxX.toFixed(1)})`);
  // crow curves leave away from the threat (within 60 deg of the escape line) and up
  const p0 = new THREE.Vector3(5, 2, 0), threat = new THREE.Vector3(), p1 = new THREE.Vector3(), p2 = new THREE.Vector3();
  for (let k = 0; k < 50; k++) {
    flightPath(p0, threat, r, p1, p2);
    const dx = p2.x - p0.x, dz = p2.z - p0.z;
    ok(dx / Math.hypot(dx, dz) > 0.5 && p1.y > p0.y + 5 && p2.y > p0.y + 10, 'crow escapes away and up');
  }
  flightPath(p0, p0, r, p1, p2);
  ok(Number.isFinite(p2.x + p2.z) && p2.distanceTo(p0) > 25, 'crow with the threat on top of it still escapes');
  return true;
}
