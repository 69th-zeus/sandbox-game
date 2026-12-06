import * as THREE from 'three/webgpu';
import { uniform, vec3 } from 'three/tsl';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { assetUrl, loadGLTF } from '../assets';
import { painterlyFromLoaded } from '../painterly/material';
import type { N } from '../painterly/types';
import { rng } from '../world/height';
import { resample, stripRootMotion } from '../world/wildlife';
import { bus, type Surface } from './events';
import type { Combat, Hit, Target } from './combat';
import type { Collider } from './controller';
import type { PlayerApi } from './player-api';
import { createRetargeter, UNDEAD_MAP, type BoneMap } from './retarget';
import { ENEMIES, POISE_PER_WEIGHT, applyHit, avoidSteer, brain, rebuff, ringSpawn, think, type Brain, type EnemyKind, type State } from './enemy-brain';
export { ENEMIES, enemiesSelfCheck } from './enemy-brain';

// M5 enemies runtime. Balance (hp, poise, speeds, attack windows) lives in enemy-brain.ts; this is models, animation,
// spawning, combat wiring and events.

const MAX_ALIVE = 4;
const RING_DESPAWN = 110, HIDE = 110, FULL_RATE = 30, SLOW_RATE = 80, SHADOW = 25; // m
const CORPSE = 40, SINK = 4; // s on the ground, s sinking
const RESPAWN: [number, number] = [6, 14]; // s between spawn attempts
const FIRST_SPAWN = 5; // s after load

/** Per-type art: model, scale, clip roles and the hit cylinder. All four GLBs face +Z (checked offline). */
interface Art {
  path: string;
  /** posed (idle) bbox target in m: height / nose-to-tail length (z) / leg span (x) */
  size: number; by: 'height' | 'length' | 'width';
  /** role -> clip name in the GLB; a name with '/' is a Mesh2Motion file (anims/x) retargeted through `map` */
  clips: Record<string, string>;
  map?: BoneMap;
  /** clips carry a global-timeline offset (each clip = one slice of a 20 s take): shift each to its keyed range */
  trim?: boolean;
  /** roles with root travel: stripped, their ground speed measured */
  rootMotion?: string[];
  /** feet bones: in-place walk / run ground speed measured from the planted foot */
  feet?: RegExp;
  /** footstep clip times per loco role (big ones only) */
  steps?: Record<string, number[]>;
  /** hit cylinder: top above the feet, radius, forward offset from the body centre, m */
  tall: number; hitR: number; fwd: number;
  /** pitch with the slope (four legs or eight) */
  quad?: boolean;
  /** no death clip: rolls onto its back */
  flip?: boolean;
  /** moves in bursts (skitter, pause) */
  burst?: boolean;
  killSize: number; surface: Surface;
  /** spawn cap and weight */
  cap: number; weight: number;
}

const ART: Record<EnemyKind, Art> = {
  troll: {
    path: 'enemies/troll.glb', size: 2.9, by: 'height', trim: true, feet: /LegAnkle/,
    clips: { idle: 'idle', alert: 'idle_break', walk: 'walk', run: 'run', attack1: 'attack1', attack2: 'attack2', hit: 'take_damage', death: 'death' },
    steps: { walk: [0, 0.97, 1.98, 2.98], run: [0.15, 0.82, 1.48, 2.15] }, // measured: lowest-ankle contacts
    tall: 2.8, hitR: 0.8, fwd: 0.15, killSize: 1.6, surface: 'flesh', cap: 1, weight: 1,
  },
  bear: {
    path: 'creatures/bear.glb', size: 2.4, by: 'length', rootMotion: ['walk', 'run', 'charge'],
    clips: {
      calm: 'Stand_Idle_01', idle: 'StandAngry_Breathing_01', walk: 'Walk', run: 'Run', hit: 'Hit_Stand_F01', death: 'Death_Stand_R01',
      swipe: 'Attack_StandAngry_01_Low', maul: 'Attack_StandAngry_01_High', charge: 'Attack_Run_01_AttackF',
    },
    tall: 1.5, hitR: 0.75, fwd: 0.45, quad: true, killSize: 1.3, surface: 'flesh', cap: 1, weight: 1.5,
  },
  spider: {
    // ponytail: the only clip is a rear-back-and-lunge with planted feet (its twin adds an 81 deg body turn); locomotion is
    // a ping-pong slice of it without the body bone, moved in bursts. A real walk cycle would replace 'skitter'.
    path: 'enemies/spider.glb', size: 2.6, by: 'width', clips: { lunge: 'Armature|Armature|ArmatureAction' },
    // hit cylinder taller than the body (~1 m) so chest-height swings connect
    tall: 1.3, hitR: 0.8, fwd: 0.3, quad: true, flip: true, burst: true, killSize: 0.8, surface: 'bone', cap: 3, weight: 3,
  },
  undead: {
    path: 'enemies/undead.glb', size: 1.85, by: 'height', map: UNDEAD_MAP, feet: /^Foot[LR]_/,
    clips: {
      idle: 'anims/zombie-idle', alert: 'anims/zombie-yell', rise: 'anims/zombie-rise', walk: 'anims/zombie-walk', run: 'anims/zombie-run',
      slash: 'Slash', death: 'anims/death-b', death2: 'anims/death-c', death3: 'anims/death-d',
    },
    tall: 1.85, hitR: 0.42, fwd: 0, killSize: 1, surface: 'flesh', cap: 3, weight: 3,
  },
};

// ------------------------------------------------------------------ species (prepared once per session, cloned per enemy)

interface Species {
  kind: EnemyKind; art: Art; template: THREE.Object3D;
  clips: Record<string, THREE.AnimationClip>;
  /** m/s of each loco role at playback rate 1 */
  natural: Record<string, number>;
  height: number; radius: number;
}

/** per-object hit flash on shared materials: each mesh's userData.flash (0..1) is uploaded when it draws (PLAN R7) */
const flashU = uniform(0).onObjectUpdate(({ object }) => (object as THREE.Object3D).userData.flash ?? 0);
const FLASH = vec3(1.6, 1.45, 1.3);

/** shift a clip's tracks to start at 0 (the troll's clips are slices of one long take) */
function trim(c: THREE.AnimationClip) {
  let t0 = Infinity, t1 = -Infinity;
  for (const t of c.tracks) { t0 = Math.min(t0, t.times[0]); t1 = Math.max(t1, t.times[t.times.length - 1]); }
  for (const t of c.tracks) t.shift(-t0);
  c.duration = t1 - t0;
}

/** in-place loop's ground speed (m/s at the template's scale): median horizontal speed of the lowest foot */
function slideSpeed(root: THREE.Object3D, clip: THREE.AnimationClip, feet: THREE.Object3D[]) {
  const mixer = new THREE.AnimationMixer(root), a = mixer.clipAction(clip).play();
  const v: number[] = [], prev = feet.map(() => new THREE.Vector3()), cur = feet.map(() => new THREE.Vector3());
  for (let k = 0; k * (1 / 60) <= clip.duration; k++) {
    a.time = k / 60; mixer.update(0); root.updateMatrixWorld(true);
    feet.forEach((f, i) => f.getWorldPosition(cur[i]));
    if (k) {
      let lo = 0;
      cur.forEach((p, i) => { if (p.y < cur[lo].y) lo = i; });
      v.push(Math.hypot(cur[lo].x - prev[lo].x, cur[lo].z - prev[lo].z) * 60);
    }
    feet.forEach((_, i) => prev[i].copy(cur[i]));
  }
  mixer.stopAllAction(); mixer.uncacheRoot(root);
  return v.sort((x, y) => x - y)[v.length >> 1] ?? 0;
}

const prepared = new Map<EnemyKind, Promise<Species>>();
function species(kind: EnemyKind) {
  let p = prepared.get(kind);
  if (!p) prepared.set(kind, (p = prepare(kind)));
  return p;
}

async function prepare(kind: EnemyKind): Promise<Species> {
  const art = ART[kind];
  const gltf = await loadGLTF(art.path);
  const inner = cloneSkinned(gltf.scene);
  const bones: THREE.Object3D[] = [], mats = new Map<THREE.Material, THREE.MeshStandardNodeMaterial>();
  let skeleton: THREE.Skeleton | undefined;
  inner.traverse((o) => {
    if ((o as THREE.Bone).isBone) bones.push(o);
    const m = o as THREE.SkinnedMesh;
    if (!m.isMesh) return;
    const src = m.material as THREE.Material;
    if (!mats.has(src)) {
      const pm = painterlyFromLoaded(src, { rim: 0.2, ink: true, crisp: 1 });
      pm.emissiveNode = (pm.emissiveNode as N).add(FLASH.mul(flashU));
      // no scene.environment: full metals reflect nothing and go black (the troll body ships as metal 1)
      pm.metalness = Math.min(pm.metalness, 0.35);
      mats.set(src, pm);
    }
    m.material = mats.get(src)!; // shared by every clone of this species
    m.frustumCulled = false; // bind-pose bounds don't follow the animation: lod() culls by its own sphere
    m.receiveShadow = true;
    m.userData.flash = 0;
    if (m.isSkinnedMesh) skeleton = m.skeleton;
  });

  const clips: Record<string, THREE.AnimationClip> = {};
  let retarget: ((c: THREE.AnimationClip) => THREE.AnimationClip) | undefined;
  for (const [role, name] of Object.entries(art.clips)) {
    if (name.includes('/')) { // Mesh2Motion: retarget while the clone is still at identity
      const [rig, file] = await Promise.all([loadGLTF('anims/skeleton.glb'), loadGLTF(`${name}.glb`)]);
      retarget ??= createRetargeter(inner, skeleton!, rig.scene, art.map);
      clips[role] = retarget(file.animations[0]);
      continue;
    }
    const c = gltf.animations.find((a) => a.name === name);
    if (!c) throw new Error(`enemies: ${kind} has no clip "${name}"`);
    clips[role] = c.clone(); // the cached glTF's clips stay untouched
  }
  inner.updateMatrixWorld(true);
  const speed: Record<string, number> = {};
  for (const [role, c] of Object.entries(clips)) {
    c.tracks = c.tracks.filter((t) => inner.getObjectByName(THREE.PropertyBinding.parseTrackName(t.name).nodeName));
    if (art.trim) trim(c);
    if (art.rootMotion?.includes(role)) speed[role] = stripRootMotion(c, inner);
  }
  if (kind === 'spider') { // locomotion: the lunge's leg flexing without the body bone, ping-ponged
    clips.skitter = resample(clips.lunge, 'skitter', 0.25, 0.9);
    clips.skitter.tracks = clips.skitter.tracks.filter((t) => !t.name.startsWith('Bone_98.'));
  }

  // measure the posed mesh, scale to size, feet on y = 0, bone centroid on the origin
  const mixer = new THREE.AnimationMixer(inner);
  mixer.clipAction(clips.idle ?? clips.skitter).play();
  mixer.update(0);
  inner.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(inner, true), size = box.getSize(new THREE.Vector3());
  const k = art.size / (art.by === 'height' ? size.y : art.by === 'length' ? size.z : size.x);
  const mid = new THREE.Vector3();
  for (const b of bones) mid.add(b.getWorldPosition(new THREE.Vector3()).divideScalar(bones.length));
  mixer.stopAllAction();
  mixer.uncacheRoot(inner);
  inner.scale.multiplyScalar(k);
  inner.position.set(-mid.x * k, -box.min.y * k, -mid.z * k);
  const template = new THREE.Group();
  template.add(inner);
  template.updateMatrixWorld(true);
  for (const r in speed) speed[r] *= k;
  if (art.feet) {
    const feet = bones.filter((b) => art.feet!.test(b.name));
    for (const r of ['walk', 'run']) if (clips[r] && !speed[r]) speed[r] = slideSpeed(template, clips[r], feet);
  }
  return { kind, art, template, clips, natural: speed, height: size.y * k, radius: Math.max(1.2, size.length() * k * 0.6) };
}

/** a type whose clips come from optional files (the undead) only loads when all of them are served */
async function available(art: Art) {
  const files = Object.values(art.clips).filter((c) => c.includes('/'));
  const ok = await Promise.all(files.map((f) => fetch(assetUrl(`${f}.glb`), { method: 'HEAD' })
    .then((r) => r.ok && !(r.headers.get('content-type') ?? '').includes('text/html')) // Vite answers a missing file with index.html
    .catch(() => false)));
  return ok.every(Boolean);
}

// ------------------------------------------------------------------ runtime

interface Enemy {
  sp: Species; b: Brain; obj: THREE.Object3D; mixer: THREE.AnimationMixer; meshes: THREE.Mesh[];
  acts: Record<string, THREE.AnimationAction>; cur: THREE.AnimationAction | null; prev: State;
  acc: number; shadow: boolean; target: Target; registered: boolean; death: string;
  flash: number; jolt: number; joltV: number; twist: number; twistV: number; y: number; stepT: number; stepA: THREE.AnimationAction | null;
}

export interface EnemyOptions {
  scene: THREE.Object3D;
  combat: Combat;
  player: PlayerApi;
  ground: (x: number, z: number) => number;
  /** trunks / rocks near (x, z) within r, written to out; omit for no avoidance */
  collidersNear?: (x: number, z: number, r: number, out: Collider[]) => Collider[];
  /** where enemies may spawn (world bounds); omit for anywhere */
  inside?: (x: number, z: number) => boolean;
  seed: number;
}
export interface Enemies {
  update(t: number, dt: number, camera: THREE.PerspectiveCamera): void;
  dispose(): void;
  /** living enemies (corpses excluded) */
  readonly alive: number;
  /** debug / scripted: spawn `kind` at (x, z) now (ignores caps); unknown or unloaded kinds are ignored */
  spawn(kind: string, x: number, z: number): void;
  /** debug: "kind state hp dist" per enemy (dbg.enemies.states in the console) */
  readonly states: string[];
  /** one idle instance per loaded type, never added to the scene: `await renderer.compileAsync(enemies.warmup, camera, scene)` */
  readonly warmup: THREE.Object3D;
}

const _cam = new THREE.Vector3(), _v = new THREE.Vector3(), _d = new THREE.Vector3(), _p = new THREE.Vector3(), _k = new THREE.Vector3();
const _pm = new THREE.Matrix4(), _sphere = new THREE.Sphere(), _frustum = new THREE.Frustum();
const ENGAGED = new Set<State>(['chase', 'windup', 'attack', 'recover', 'stagger']);

/** Troll, bear, spiders (+ undead when its Mesh2Motion clips are present): spawned in a ring in the fog, fight the knight. */
export async function createEnemies(o: EnemyOptions): Promise<Enemies> {
  const r = rng(o.seed + 7919);
  const group = new THREE.Group();
  group.name = 'enemies';
  o.scene.add(group);
  const kinds = Object.keys(ART) as EnemyKind[];
  const loaded = await Promise.all(kinds.map(async (k) => (k === 'undead' && !(await available(ART[k])) ? null
    : species(k).catch((err) => { console.warn(`enemies: ${k} disabled`, err); return null; }))));
  const types = new Map<EnemyKind, Species>();
  loaded.forEach((s) => { if (s) types.set(s.kind, s); });
  const warmup = new THREE.Group();
  for (const s of types.values()) warmup.add(cloneSkinned(s.template));

  const list: Enemy[] = [];
  const cols: Collider[] = [];
  let spawnT = FIRST_SPAWN, engaged = false, disposed = false;
  const ctx = { px: 0, pz: 0, alive: true, r };

  const once = (sp: Species, role: string) => /^(hit|death|alert|rise)/.test(role) || ENEMIES[sp.kind].attacks.some((a) => a.clip === role);

  function spawn(kind: EnemyKind, x: number, z: number) {
    const sp = types.get(kind);
    if (!sp || disposed) return;
    const obj = cloneSkinned(sp.template);
    obj.rotation.order = 'YXZ'; // yaw, then pitch in the yawed frame
    const meshes: THREE.Mesh[] = [];
    obj.traverse((m) => { if ((m as THREE.Mesh).isMesh) meshes.push(m as THREE.Mesh); });
    group.add(obj);
    const mixer = new THREE.AnimationMixer(obj), acts: Record<string, THREE.AnimationAction> = {};
    for (const role in sp.clips) {
      const a = (acts[role] = mixer.clipAction(sp.clips[role]));
      if (once(sp, role)) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
      else if (role === 'skitter') a.setLoop(THREE.LoopPingPong, Infinity);
    }
    const p = o.player.pos, rise = sp.clips.rise;
    const b = brain(ENEMIES[kind], x, z, Math.atan2(p.x - x, p.z - z) + (r() - 0.5), rise ? 'rise' : 'idle', rise ? rise.duration * 0.95 : 1 + 2 * r());
    const deaths = Object.keys(sp.clips).filter((c) => c.startsWith('death'));
    const e: Enemy = {
      sp, b, obj, mixer, meshes, acts, cur: null, prev: b.state, acc: 0, shadow: false, registered: true,
      death: deaths[Math.floor(r() * deaths.length)] ?? '', flash: 0, jolt: 0, joltV: 0, twist: 0, twistV: 0, y: o.ground(x, z), stepT: 0, stepA: null,
      target: null!,
    };
    e.target = {
      kind: 'enemy', x, z, y0: e.y, y1: e.y + sp.art.tall, r: sp.art.hitR, fx: 'blood', surface: sp.art.surface,
      alive: () => e.registered && e.b.state !== 'dead',
      hit: (h) => onHit(e, h),
    };
    o.combat.addMover(e.target);
    animate(e, true);
    place(e, 0);
    list.push(e);
  }

  function free(e: Enemy) {
    if (e.registered) { o.combat.remove(e.target); e.registered = false; }
    e.obj.removeFromParent();
    e.mixer.stopAllAction(); e.mixer.uncacheRoot(e.obj);
    for (const m of e.meshes) m.dispose(); // frees this clone's RenderObjects; species geometry / materials stay cached
    list.splice(list.indexOf(e), 1);
  }

  function onHit(e: Enemy, h: Hit) {
    const w = h.weight ?? (h.heavy ? 1 : 0.4);
    const res = applyHit(e.b, h.damage, w, h.knockback ?? 1.5 + 4 * w, h.dir.x, h.dir.z, h.poise ?? w * POISE_PER_WEIGHT);
    if (!res) return;
    e.flash = 1;
    // rocks back and twists with the blade (cut left-to-right turns it the other way), lighter bodies further
    const k = ((res === 'hit' ? 1.6 : 2.6) * (0.5 + w)) / Math.sqrt(e.b.def.mass), yaw = e.b.yaw;
    e.joltV -= k;
    e.twistV -= k * 0.8 * (h.dir.x * Math.cos(yaw) - h.dir.z * Math.sin(yaw)); // +roll tips the top to local -X
    if (res === 'stagger') { h.hitstop *= 1.3; h.shake += 0.1; } // a poise break lands heavier
    if (res === 'kill') {
      h.heavy = true; h.hitstop = Math.max(h.hitstop, 0.12); h.shake = Math.max(h.shake, 0.55);
      // ponytail: the target is unregistered on the next update, not here: combat.update is still iterating its hits
      bus.emit('kill', { kind: e.sp.kind, point: _k.set(e.b.x, e.y + e.sp.art.tall * 0.6, e.b.z), dir: h.dir, size: e.sp.art.killSize, surface: 'flesh' });
    }
  }

  /** the knight answers an enemy blow (PlayerApi.damage), the enemy reacts */
  function strike(e: Enemy) {
    const a = ENEMIES[e.sp.kind].attacks[e.b.atk], pl = o.player.pos;
    _d.set(pl.x - e.b.x, 0, pl.z - e.b.z).normalize();
    _p.set(pl.x, pl.y + 1.25, pl.z).addScaledVector(_d, -0.35);
    const res = o.player.damage({ amount: a.damage, dir: _d, heavy: a.heavy, point: _p });
    if (rebuff(e.b, res)) { e.joltV -= 3 / Math.sqrt(e.b.def.mass); return; } // parried / blocked: recoil (stagger), animate() restarts the hit clip
    if (res === 'hit' || res === 'dead') {
      bus.emit('hit', { by: 'enemy', kind: e.sp.kind, point: _p, dir: _d, surface: 'metal', weight: a.heavy ? 1 : 0.5, kill: res === 'dead' });
    }
  }

  /** clip for the brain's state; restarts one-shots on a fresh state */
  function animate(e: Enemy, fresh: boolean) {
    const b = e.b, sp = e.sp, nat = sp.natural;
    let role: string, ts = 1, fade = 0.25;
    switch (b.state) {
      case 'rise': role = 'rise'; break;
      case 'windup': case 'attack': case 'recover': {
        const a = ENEMIES[sp.kind].attacks[b.atk];
        role = a.clip; ts = a.ts; fade = 0.12;
        break;
      }
      case 'stagger': role = 'hit'; fade = 0.1; ts = e.acts.hit ? 1 : 0; break;
      case 'dead': role = e.death; fade = 0.15; ts = e.death ? 1 : 0; break;
      case 'notice': role = 'alert'; break;
      default: {
        const s = b.speed;
        if (s < 0.15) role = b.state === 'chase' || !sp.clips.calm ? 'idle' : 'calm';
        else {
          role = nat.run && s > (nat.walk + nat.run) / 2 ? 'run' : 'walk';
          ts = nat[role] ? THREE.MathUtils.clamp(s / nat[role], 0.5, 2.2) : 1;
        }
      }
    }
    if (!e.acts[role] && e.acts.skitter) ts = b.state === 'stagger' || b.state === 'dead' ? 0 : 0.6 + b.speed * 0.45; // spider
    const next = e.acts[role] ?? e.acts.skitter ?? e.acts.idle;
    if (next === e.cur && !fresh) { next.timeScale = ts; return; }
    next.reset().timeScale = ts;
    if (next !== e.cur) {
      next.play();
      if (e.cur) next.crossFadeFrom(e.cur, fade, false);
      e.cur = next;
    }
  }

  /** feet on the ground, slope pitch, hit rock-back, spider flip; keeps the combat cylinder on the body */
  function place(e: Enemy, dt: number) {
    const b = e.b, art = e.sp.art, s = Math.sin(b.yaw), c = Math.cos(b.yaw);
    e.joltV += (-70 * e.jolt - 9 * e.joltV) * dt; // damped spring back to upright
    e.jolt += e.joltV * dt;
    e.twistV += (-70 * e.twist - 9 * e.twistV) * dt;
    e.twist += e.twistV * dt;
    let pitch = 0, roll = 0, lift = 0;
    e.y = o.ground(b.x, b.z);
    if (art.quad) {
      const h = e.sp.art.hitR * 1.2, hf = o.ground(b.x + s * h, b.z + c * h), hb = o.ground(b.x - s * h, b.z - c * h);
      pitch = Math.atan2(hb - hf, 2 * h);
      e.y = (hf + hb) / 2;
    }
    if (b.state === 'dead') {
      if (art.flip) { const u = Math.min(1, b.t / 0.5); roll = Math.PI * u * u * (3 - 2 * u); lift = e.sp.height * 0.8 * (1 - Math.cos(roll)) / 2 + Math.sin(roll) * 0.4; }
      if (b.t > CORPSE) lift -= ((b.t - CORPSE) / SINK) * (e.sp.height + 0.5);
    }
    e.obj.position.set(b.x, e.y + lift, b.z);
    e.obj.rotation.set(pitch + e.jolt, b.yaw, roll + e.twist);
    const t = e.target;
    t.x = b.x + s * art.fwd; t.z = b.z + c * art.fwd; t.y0 = e.y; t.y1 = e.y + art.tall;
    t.staggered = b.state === 'stagger' && b.broken; // a poise break or parry opens the execution finisher (main.ts isStaggered)
  }

  /** visibility, shadow casting and mixer rate by camera distance */
  function lod(e: Enemy, dt: number) {
    const p = e.obj.position, dist = p.distanceTo(_cam);
    e.obj.visible = dist < HIDE && _frustum.intersectsSphere(_sphere.set(_v.copy(p).setY(p.y + e.sp.height / 2), e.sp.radius));
    const sh = dist < SHADOW;
    if (sh !== e.shadow) { e.shadow = sh; for (const m of e.meshes) m.castShadow = sh; }
    e.acc = Math.min(e.acc + dt, 0.25);
    const step = !e.obj.visible || dist > SLOW_RATE ? Infinity : dist < FULL_RATE ? 0 : 1 / 15;
    if (e.acc >= step) { e.mixer.update(e.acc); e.acc = 0; }
    if (e.flash > 0) {
      e.flash = Math.max(0, e.flash - dt / 0.06); // holds through the hit-stop (dt = 0), then ~60 ms
      for (const m of e.meshes) m.userData.flash = e.flash;
    }
  }

  /** footstep events for types with plant times (the troll) */
  function steps(e: Enemy) {
    const st = e.sp.art.steps, a = e.cur;
    if (!st || !a || e.b.state === 'dead') return;
    let role: string | undefined;
    for (const k in st) if (e.acts[k] === a) role = k;
    const now = a.time, prev = e.stepT, same = e.stepA === a;
    e.stepT = now; e.stepA = a;
    if (!role || !same || a.weight < 0.5 || e.obj.position.distanceTo(_cam) > 45) return;
    for (const p of st[role]) {
      if (now >= prev ? p > prev && p <= now : p > prev || p <= now) {
        bus.emit('step', { who: 'enemy', kind: e.sp.kind, pos: e.obj.position, run: role === 'run' });
      }
    }
  }

  function trySpawn(camera: THREE.PerspectiveCamera) {
    const alive = list.filter((e) => e.b.state !== 'dead');
    if (alive.length >= MAX_ALIVE) return;
    const open = [...types.values()].filter((s) => alive.filter((e) => e.sp === s).length < s.art.cap);
    if (!open.length) return;
    let w = r() * open.reduce((sum, s) => sum + s.art.weight, 0), sp = open[0];
    for (const s of open) if ((w -= s.art.weight) < 0) { sp = s; break; }
    camera.getWorldDirection(_v);
    const out = [0, 0], pl = o.player.pos;
    const ok = (x: number, z: number) => (!o.inside || o.inside(x, z))
      && !_frustum.intersectsSphere(_sphere.set(_v.set(x, o.ground(x, z) + 1.5, z), 3))
      && !(o.collidersNear?.(x, z, 2, cols).some((c) => Math.hypot(c.x - x, c.z - z) < c.r + 1.5));
    if (ringSpawn(pl.x, pl.z, Math.atan2(_v.x, _v.z), r, ok, out)) spawn(sp.kind, out[0], out[1]);
  }

  return {
    warmup,
    get states() {
      const p = o.player.pos;
      return list.map((e) => `${e.sp.kind} ${e.b.state} ${Math.max(0, e.b.hp).toFixed(0)}hp ${Math.hypot(e.b.x - p.x, e.b.z - p.z).toFixed(1)}m`);
    },
    get alive() { return list.reduce((n, e) => n + (e.b.state === 'dead' ? 0 : 1), 0); },
    spawn(kind, x, z) { if (kind in ART) spawn(kind as EnemyKind, x, z); },
    update(_t, dt, camera) {
      if (dt <= 0 || disposed) return; // hit-stop: everything holds (flashes stay lit)
      dt = Math.min(dt, 0.1);
      _frustum.setFromProjectionMatrix(_pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem, camera.reversedDepth);
      _cam.setFromMatrixPosition(camera.matrixWorld);
      if ((spawnT -= dt) <= 0) { spawnT = RESPAWN[0] + (RESPAWN[1] - RESPAWN[0]) * r(); trySpawn(camera); }

      const pl = o.player.pos;
      ctx.px = pl.x; ctx.pz = pl.z; ctx.alive = o.player.alive;
      for (let i = list.length - 1; i >= 0; i--) {
        const e = list[i], b = e.b, rad = b.def.radius;
        if (Math.hypot(b.x - pl.x, b.z - pl.z) > RING_DESPAWN || (b.state === 'dead' && b.t > CORPSE + SINK)) { free(e); continue; }
        if (b.state === 'dead' && e.registered) { o.combat.remove(e.target); e.registered = false; }
        const near = o.collidersNear && b.state !== 'dead' ? o.collidersNear(b.x, b.z, 4, cols) : null;
        b.avoid = near ? avoidSteer(b.x, b.z, b.yaw, rad, near) : 0;
        const x0 = b.x, z0 = b.z;
        ctx.alive = o.player.alive; // an earlier enemy this frame may have killed the knight
        const ev = think(b, dt, ctx);
        if (e.sp.art.burst && (b.state === 'chase' || b.state === 'wander')) { // skitter: dash, pause, dash
          const f = 0.25 + 1.6 * Math.max(0, Math.sin(b.t * 7 + i));
          b.x = x0 + (b.x - x0) * f; b.z = z0 + (b.z - z0) * f;
        }
        const pos = e.obj.position;
        if (ev === 'notice') bus.emit('enemyAlert', { kind: e.sp.kind, pos });
        else if (ev === 'windup') bus.emit('enemyWindup', { kind: e.sp.kind, pos, heavy: b.def.attacks[b.atk].heavy });
        else if (ev === 'swing') { const a = b.def.attacks[b.atk]; bus.emit('swing', { by: 'enemy', attack: `${e.sp.kind}.${a.clip}`, weight: a.heavy ? 0.9 : 0.5, pos }); }
        else if (ev === 'strike') strike(e);
        if (b.state !== 'dead') { // hard contacts: trunks, the knight (enemies give way: it has no physics body)
          for (const c of near ?? []) {
            const dx = b.x - c.x, dz = b.z - c.z, d = Math.hypot(dx, dz), m = c.r + rad;
            if (d < m && d > 1e-4) { b.x = c.x + (dx / d) * m; b.z = c.z + (dz / d) * m; }
          }
          const dx = b.x - pl.x, dz = b.z - pl.z, d = Math.hypot(dx, dz), m = rad + 0.45;
          if (d < m && d > 1e-4) { b.x = pl.x + (dx / d) * m; b.z = pl.z + (dz / d) * m; }
        }
      }
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) { // separation
        const a = list[i].b, c = list[j].b;
        if (a.state === 'dead' || c.state === 'dead') continue;
        const dx = c.x - a.x, dz = c.z - a.z, d = Math.hypot(dx, dz), m = a.def.radius + c.def.radius + 0.2;
        if (d < m && d > 1e-4) { const f = (m - d) / (2 * d); a.x -= dx * f; a.z -= dz * f; c.x += dx * f; c.z += dz * f; }
      }
      let fighting = 0;
      for (const e of list) {
        const b = e.b, fresh = b.state !== e.prev && (b.state === 'windup' || b.state === 'stagger' || b.state === 'dead' || b.state === 'notice' || b.state === 'rise');
        if (b.state === 'stagger' && e.prev === 'stagger' && b.t < dt * 1.5) animate(e, true); // re-staggered
        else animate(e, fresh);
        e.prev = b.state;
        if ((b.state === 'windup' || b.state === 'attack' || b.state === 'recover') && e.cur) { // keep the swing on the brain's clock (off-screen mixers freeze)
          const ct = b.t * b.def.attacks[b.atk].ts;
          if (Math.abs(e.cur.time - ct) > 0.1) e.cur.time = ct;
        }
        place(e, dt);
        lod(e, dt);
        steps(e);
        if (ENGAGED.has(b.state)) fighting++;
      }
      if ((fighting > 0) !== engaged) { engaged = fighting > 0; bus.emit('engaged', { on: engaged }); }
    },
    dispose() {
      disposed = true;
      while (list.length) free(list[0]);
      group.removeFromParent();
      if (engaged) { engaged = false; bus.emit('engaged', { on: false }); }
    },
  };
}
