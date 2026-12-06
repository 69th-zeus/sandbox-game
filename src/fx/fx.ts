import * as THREE from 'three/webgpu';
import { bus as gameBus, type GameEvents, type Surface } from '../game/events';
import { Shake, shakeSelfCheck } from './shake';
import { ImpactFX, impactSelfCheck } from './impact';
import { Particles, particlesSelfCheck, type EmitOpts } from './particles';
import { SwordTrail, trailSelfCheck } from './trail';
import { BloodDecals, decalsSelfCheck } from './decals';
import { Flashes } from './flash';

// ------------------------------------------------------------------ impact director (pure, see fxSelfCheck)

export type Variant = 'quiet' | 'streak' | 'cross' | 'ink' | 'lines' | 'frameInk' | 'frameNeg' | 'frameRed';

/** weights per tier [light, medium, heavy/kill]; frame = ImpactFX style; bleeds = only on surfaces that bleed */
const VARIANTS: { id: Variant; w: [number, number, number]; frame?: number; bleeds?: boolean }[] = [
  { id: 'quiet', w: [5, 1.5, 0] }, // debris + kick only
  { id: 'streak', w: [4, 3, 0.5] }, // white-hot slash along the cut
  { id: 'cross', w: [1, 1.5, 1] }, // two crossing slashes
  { id: 'ink', w: [0, 2.5, 1] }, // sumi-ink burst
  { id: 'lines', w: [1, 2, 1.5] }, // speed lines, no frame
  { id: 'frameInk', w: [0, 0, 4], frame: 0 }, // ink on cream
  { id: 'frameNeg', w: [0, 0, 3], frame: 1 }, // cream on ink
  { id: 'frameRed', w: [0, 0, 2.5], frame: 2, bleeds: true }, // crimson on bone
];
const BLEEDS: Record<Surface, boolean> = { flesh: true, feather: true, bone: true, wood: false, metal: false, stone: false };

export const tierOf = (weight: number, kill: boolean) => (kill || weight >= 0.75 ? 2 : weight >= 0.35 ? 1 : 0);

/** Picks the screen response for a hit: weighted by tier, never the same variant twice, never the same frame twice. */
export class Director {
  last: Variant | null = null;
  lastFrame = -1;
  constructor(private rnd: () => number = Math.random) {}

  pick(weight: number, kill: boolean, surface: Surface): (typeof VARIANTS)[number] {
    const tier = tierOf(weight, kill);
    let total = 0;
    for (const v of VARIANTS) total += this.weight(v, tier, surface);
    let r = this.rnd() * total, pick = VARIANTS[1];
    for (const v of VARIANTS) {
      const w = this.weight(v, tier, surface);
      if (w > 0) pick = v; // float fallthrough lands on the last valid one
      if ((r -= w) < 0 && w > 0) break;
    }
    this.last = pick.id;
    return pick;
  }

  /** call when a frame really showed (ImpactFX can hold one back for the 3 flashes/s cap) */
  framed(style: number): void { this.lastFrame = style; }

  private weight(v: (typeof VARIANTS)[number], tier: number, surface: Surface) {
    if (v.id === this.last || (v.frame !== undefined && v.frame === this.lastFrame) || (v.bleeds && !BLEEDS[surface])) return 0;
    return v.w[tier];
  }
}

// ------------------------------------------------------------------ palettes (sRGB)

type Pal = readonly [number, number];
const BLOOD: Pal[] = [[0x6a0c0c, 0x2a0303], [0x4e0707, 0x1c0202], [0x7a1010, 0x3a0505]]; // fresh, dark, arterial
const MIST: Pal = [0x4a0808, 0x2a0404];
const BARK_DUST: Pal = [0x7a6650, 0x5e4c3a];
const DIRT_DUST: Pal = [0x7d7262, 0x655b4d];
const GRIT: Pal = [0x8a8780, 0x55524c];
const STONE_DUST: Pal = [0x9a968c, 0x7c786e];
const BONE: Pal = [0xe6dcc6, 0xb4a68a];
const EMBER_GOLD: Pal = [0xffe2b0, 0xff8a3a];
const EMBER_BLOOD: Pal = [0xff7a5a, 0xb01a10];
/** slash streak warmth per surface: 0 cool steel .. 1 gold */
const WARM: Record<Surface, number> = { metal: 0.1, stone: 0.25, bone: 0.4, flesh: 0.45, feather: 0.5, wood: 0.7 };

// ------------------------------------------------------------------ tuning knobs

export const fxTuning = {
  /** droplet landings that leave a splat decal */
  splatChance: 0.55,
  /** perfect parry slow-mo, see timeScale() */
  parryScale: 0.3,
  parrySeconds: 0.45,
  /** trail stays blood-tinted this long after a flesh hit (s) */
  bloodTrail: 3.5,
  /** zoom punch on heavy hits (fraction of zoom) */
  zoomPunch: 0.05,
};

const SCHED = 32; // queued arterial pulses
const rand = (a: number, b: number) => a + Math.random() * (b - a);

const _v = new THREE.Vector3(), _w = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);
const O: EmitOpts = {};
/** the shared emit options object, rewritten per emit */
const opt = (palette?: Pal, size = 1, cone?: number): EmitOpts => { O.palette = palette; O.size = size; O.cone = cone; return O; };

/** out = horizontal `dir` turned by up to +-yawJ rad, then lifted by `up`, normalised */
function spray(out: THREE.Vector3, dir: THREE.Vector3, up: number, yawJ: number, sign = 1): THREE.Vector3 {
  const a = (Math.random() * 2 - 1) * yawJ, c = Math.cos(a), s = Math.sin(a);
  return out.set((dir.x * c - dir.z * s) * sign, up, (dir.x * s + dir.z * c) * sign).normalize();
}

type Bus = Pick<typeof gameBus, 'on'>;

export interface FxOptions {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** pipeline params (createPipeline().params): needs the hurt / desat uniforms */
  P: { hurt: { value: number }; desat: { value: number } };
  ground: (x: number, z: number) => number;
  shake: Shake;
  impact: ImpactFX;
  particles: Particles;
  trail: SwordTrail;
  /** event source, default the game bus (the self-check passes a private one) */
  events?: Bus;
}

/**
 * Presentation layer: subscribes to the game bus and turns hits, kills, blocks, hurts, landings and falls into
 * debris, blood, decals, slash marks, impact frames, camera kicks and screen pulses. Gameplay never imports it.
 * Owns the blood decals and the slash/ink marks; drives (not owns) particles, impact, shake and trail.
 */
export function createFx(o: FxOptions) {
  const { scene, camera, P, shake, impact, particles, trail } = o;
  const events = o.events ?? gameBus;
  const decals = new BloodDecals(o.ground);
  const flashes = new Flashes();
  const director = new Director();
  scene.add(decals.object, flashes.object);

  let hurt = 0, desat = 0, zoomP = 0, zoomV = 0, slow = 0;
  const sched = new Float32Array(SCHED * 9); // t, pos xyz, dir xyz, count, speed
  let nSched = 0;

  particles.onLand = (x, z, size, vx, vz) => { if (Math.random() < fxTuning.splatChance) decals.splat(x, z, size, vx, vz); };
  trail.onShed = (pos, vel) => {
    particles.emit('embers', pos, vel, 1, 0.4 + vel.length() * 0.12, opt(trail.blood > 0.3 ? EMBER_BLOOD : EMBER_GOLD, 1, 1));
  };

  const zoomKick = (a: number) => { zoomV += a * 33; };
  const pulse = (h: number, d: number) => { hurt = Math.max(hurt, h); desat = Math.max(desat, d); };
  /** horizontal unit vector from p toward the camera */
  const towardCam = (out: THREE.Vector3, p: THREE.Vector3) => {
    out.set(camera.position.x - p.x, 0, camera.position.z - p.z);
    return out.lengthSq() > 1e-6 ? out.normalize() : out.set(0, 0, 1);
  };
  const queue = (t: number, p: THREE.Vector3, d: THREE.Vector3, count: number, speed: number) => {
    if (nSched >= SCHED) return;
    sched.set([t, p.x, p.y, p.z, d.x, d.y, d.z, count, speed], nSched++ * 9);
  };
  const bleed = (p: THREE.Vector3, d: THREE.Vector3, k: number) => {
    const pal = BLOOD[(Math.random() * BLOOD.length) | 0];
    particles.emit('blood', p, spray(_v, d, 0.25, 0.35), (10 + 22 * k) * rand(0.75, 1.25), 4 + 2.5 * k, opt(pal, 1, rand(0.22, 0.38))); // spray along the cut
    particles.emit('blood', p, spray(_v, d, 0.9, 0.6), 6 + 10 * k, 2.2, opt(pal, 0.8, 0.9)); // droplets
    particles.emit('blood', p, spray(_v, d, 0.5, 0.5, -1), 3 + 4 * k, 1.8, opt(pal, 0.7, 0.6)); // back-spatter
    particles.emit('dust', p, _up, 1 + 3 * k, 0.6, opt(MIST, 0.5 + 0.4 * k));
    decals.splat(p.x + d.x * 0.3, p.z + d.z * 0.3, 0.02 + 0.015 * k, d.x * 2, d.z * 2);
  };

  // --- per-surface debris
  const debris = (e: GameEvents['hit'], k: number) => {
    const p = e.point, d = e.dir;
    switch (e.surface) {
      case 'flesh': bleed(p, d, k); break;
      case 'wood':
        particles.emit('chips', p, spray(_v, d, 0.6, 0.4, -1), (12 + 18 * k) * rand(0.8, 1.2), rand(2.8, 4.2));
        particles.emit('dust', p, _up, 1 + 4 * k, 1.2, opt(BARK_DUST));
        if (e.kind === 'tree') particles.emit('needles', _w.set(p.x, p.y + 3, p.z), _v.set(0, -1, 0), 14 + 40 * k);
        break;
      case 'metal':
        particles.emit('sparks', p, spray(_v, d, 0.5, 0.6, -1), (16 + 28 * k) * rand(0.8, 1.2), 6 + 3 * k);
        break;
      case 'stone':
        particles.emit('chips', p, spray(_v, d, 0.6, 0.5, -1), 8 + 14 * k, 3, opt(GRIT, 0.55));
        particles.emit('sparks', p, spray(_v, d, 0.4, 0.6, -1), 5 + 10 * k, 5);
        particles.emit('dust', p, _up, 2 + 4 * k, 1, opt(STONE_DUST));
        break;
      case 'feather':
        particles.emit('feathers', p, spray(_v, d, 0.8, 0.8), (5 + 10 * k) * rand(0.8, 1.2), 2.2);
        particles.emit('blood', p, spray(_v, d, 0.3, 0.4), 4 + 6 * k, 3, opt(BLOOD[0], 0.7, 0.5));
        break;
      case 'bone':
        particles.emit('chips', p, spray(_v, d, 0.6, 0.5, -1), 6 + 10 * k, 3, opt(BONE, 0.6));
        particles.emit('blood', p, spray(_v, d, 0.3, 0.4), 4 + 8 * k, 3.2, opt(BLOOD[1], 0.8, 0.4));
        break;
    }
  };

  // --- the screen response the director picked
  const present = (e: GameEvents['hit']) => {
    const w = THREE.MathUtils.clamp(e.weight, 0, 1), p = e.point, d = e.dir;
    const v = director.pick(w, e.kill, e.surface);
    const warm = THREE.MathUtils.clamp(WARM[e.surface] + rand(-0.15, 0.15), 0, 1);
    const len = rand(0.9, 1.4) * (0.8 + 0.5 * w), wid = rand(0.05, 0.08) * (0.8 + 0.6 * w);
    switch (v.id) {
      case 'streak': flashes.streak(p, d, len, wid, rand(0.13, 0.19), rand(-0.25, 0.25), rand(2.5, 4) + 2 * w, warm); break;
      case 'cross': {
        const a = rand(0.45, 0.8);
        flashes.streak(p, d, len, wid, rand(0.14, 0.2), a, rand(3, 4.5) + 2 * w, warm);
        flashes.streak(p, d, len * rand(0.7, 0.9), wid * 0.8, rand(0.12, 0.17), -a + rand(-0.2, 0.2), rand(2.5, 4) + 2 * w, warm);
        break;
      }
      case 'ink': flashes.splash(p, rand(0.45, 0.65) + 0.35 * w, rand(0.2, 0.28), BLEEDS[e.surface] ? 1 : 0); break;
      case 'lines': impact.hit(p, false, 0, 0.45 + 0.45 * w, 0.12 + 0.1 * w); break;
      case 'quiet': break;
      default: // impact frames
        if (impact.hit(p, true, v.frame, rand(0.85, 1), rand(0.15, 0.24))) director.framed(v.frame!);
        if (Math.random() < 0.5) flashes.streak(p, d, len * 1.2, wid * 1.2, 0.2, rand(-0.3, 0.3), 5, warm);
    }
    const tier = tierOf(w, e.kill);
    shake.add((0.1 + 0.38 * w + (e.kill ? 0.15 : 0)) * rand(0.85, 1.15));
    shake.kick(d, (0.025 + 0.05 * w + (e.kill ? 0.02 : 0)) * rand(0.8, 1.2));
    if (tier === 2) zoomKick(fxTuning.zoomPunch * rand(0.8, 1.4));
    else if (tier === 1 && Math.random() < 0.3) zoomKick(fxTuning.zoomPunch * 0.3);
  };

  const offs = [
    events.on('hit', (e) => {
      const k = THREE.MathUtils.clamp(e.weight, 0, 1);
      debris(e, k);
      if (e.by !== 'player') return;
      if (BLEEDS[e.surface]) trail.blood = 1;
      present(e);
    }),

    events.on('kill', (e) => {
      const s = THREE.MathUtils.clamp(e.size, 0.2, 2), p = e.point, d = e.dir;
      if (!BLEEDS[e.surface]) { particles.emit('dust', p, _up, 6 * s, 1.4, opt(e.surface === 'wood' ? BARK_DUST : STONE_DUST, 1.2)); return; }
      if (e.surface === 'feather') particles.emit('feathers', p, _up, 14 + 16 * s, 2.6, opt(undefined, 1, 1.4));
      // arterial jets: 2-3 streams pulsing three times, weaker each beat (queued: they freeze in hit-stop)
      const jets = Math.random() < 0.5 ? 2 : 3;
      for (let j = 0; j < jets; j++) {
        spray(_v, d, rand(0.6, 1.1), 1.2);
        for (let b = 0; b < 3; b++) queue(j * 0.05 + b * rand(0.14, 0.2), p, _v, (10 - 3 * b) * s, 5.5 - b);
      }
      particles.emit('dust', p, _up, 4 + 4 * s, 0.8, opt(MIST, 1 + 0.5 * s));
      particles.emit('blood', p, _up, 24 * s, 2.8, opt(BLOOD[(Math.random() * 3) | 0], 1, 1.1));
      decals.pool(p.x + d.x * 0.35 * s, p.z + d.z * 0.35 * s, (0.15 + 0.6 * s) * rand(0.85, 1.15), 0.35);
      const n = Math.round(5 + 5 * s);
      for (let i = 0; i < n; i++) {
        const a = Math.atan2(d.z, d.x) + rand(-1.4, 1.4), r = rand(0.3, 1.4) * s;
        decals.splat(p.x + Math.cos(a) * r, p.z + Math.sin(a) * r, rand(0.015, 0.035), Math.cos(a) * 2, Math.sin(a) * 2);
      }
      pulse(0.28, 0.3);
    }),

    events.on('swing', (e) => { if (e.by === 'player') trail.style(e.weight, e.attack); }),

    events.on('block', (e) => {
      const big = e.perfect, p = e.point;
      towardCam(_w, p);
      particles.emit('sparks', p, _v.copy(_w).setY(0.5), big ? 48 : 22, big ? 8.5 : 6, opt(undefined, 1, 0.9));
      const a = rand(0.5, 0.8);
      flashes.streak(p, _w.set(1, 0, 0), big ? 1.3 : 0.8, big ? 0.12 : 0.07, big ? 0.18 : 0.12, a, big ? 6 : 4, 0.8);
      flashes.streak(p, _w, big ? 1.1 : 0.6, big ? 0.1 : 0.06, big ? 0.16 : 0.1, -a, big ? 5 : 3.5, 0.8);
      shake.add(big ? 0.35 : 0.2);
      shake.kick(towardCam(_w, p), big ? 0.04 : 0.03);
      if (big) {
        const style = director.lastFrame === 1 ? 0 : 1;
        if (impact.hit(p, true, style, 1, 0.25)) director.framed(style);
        zoomKick(fxTuning.zoomPunch);
        slow = fxTuning.parrySeconds;
      } else impact.hit(p, false, 0, 0.4, 0.1);
    }),

    events.on('playerHurt', (e) => {
      const p = e.point;
      pulse(0.45 + (e.heavy ? 0.3 : 0) + (1 - THREE.MathUtils.clamp(e.health, 0, 1)) * 0.2, e.heavy ? 0.55 : 0.35);
      towardCam(_w, p);
      particles.emit('blood', p, _v.copy(_w).negate().setY(0.6), e.heavy ? 16 : 8, 2.5, opt(BLOOD[1], 0.9, 0.7));
      particles.emit('dust', p, _up, 2, 0.5, opt(MIST, 0.6));
      shake.add(e.heavy ? 0.55 : 0.3);
      shake.kick(_w, e.heavy ? 0.08 : 0.05); // knocked away from the blow
    }),

    events.on('land', (e) => {
      if (!e.hard) return;
      const p = e.pos;
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2 + rand(-0.2, 0.2);
        particles.emit('dust', _w.set(p.x, p.y + 0.1, p.z), _v.set(Math.cos(a), 0.15, Math.sin(a)), 1, rand(2.2, 3), opt(DIRT_DUST, 0.8, 0.15));
      }
      shake.add(0.15);
    }),

    events.on('roll', (e) => { particles.emit('dust', _w.copy(e.pos).setY(e.pos.y + 0.15), _up, 3, 0.8, opt(DIRT_DUST, 0.7, 1.2)); }),

    events.on('treeFall', (e) => {
      const p = e.pos;
      particles.emit('needles', _w.set(p.x, p.y + e.height * 0.55, p.z), _v.set(0, -1, 0), 70, 1.5, opt(undefined, 1, 1.5));
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        particles.emit('dust', _w.set(p.x, p.y + 0.2, p.z), _v.set(Math.cos(a), 0.2, Math.sin(a)), 1, 1.8, opt(BARK_DUST, 1.1, 0.3));
      }
    }),

    events.on('smash', (e) => {
      particles.emit('dust', e.pos, _up, 8, 1.4, opt(BARK_DUST, 1.2));
      particles.emit('chips', e.pos, _up, 18, 3.5, opt(undefined, 1, 1.2));
    }),
  ];

  return {
    /** dt = game time (0 in hit-stop: debris and decals freeze); real = wall time (marks, pulses, camera punch) */
    update(dt: number, real: number): void {
      particles.update(dt);
      decals.update(dt);
      impact.update(real);
      flashes.update(real, camera);

      // queued arterial pulses
      for (let i = 0; i < nSched;) {
        const s = i * 9;
        if ((sched[s] -= dt) > 0) { i++; continue; }
        particles.emit('blood', _w.set(sched[s + 1], sched[s + 2], sched[s + 3]), _v.set(sched[s + 4], sched[s + 5], sched[s + 6]), sched[s + 7], sched[s + 8], opt(BLOOD[2], 1.1, 0.12));
        if (i !== --nSched) sched.copyWithin(s, nSched * 9, nSched * 9 + 9);
      }

      // zoom punch: same under-damped spring as Shake.kick, absolute camera.zoom (the rig never touches zoom)
      if (zoomP !== 0 || zoomV !== 0) {
        const n = Math.ceil(real / 0.008), h = real / Math.max(1, n);
        for (let i = 0; i < n; i++) { zoomV = (zoomV - 400 * zoomP * h) * Math.max(0, 1 - 20 * h); zoomP += zoomV * h; }
        if (Math.abs(zoomP) < 1e-5 && Math.abs(zoomV) < 1e-4) zoomP = zoomV = 0;
        camera.zoom = 1 + THREE.MathUtils.clamp(zoomP, -0.1, 0.15) * shake.scale;
        camera.updateProjectionMatrix();
      }

      hurt *= Math.exp(-3.2 * real); desat *= Math.exp(-3.8 * real);
      if (hurt < 0.003) hurt = 0;
      if (desat < 0.003) desat = 0;
      P.hurt.value = hurt; P.desat.value = desat;
      trail.blood = Math.max(0, trail.blood - real / fxTuning.bloodTrail);
      slow = Math.max(0, slow - real);
    },

    /** hit-stop seconds for a blow: heavier and killing blows freeze longer, +-15% so no two feel identical */
    hitstopFor(weight: number, kill: boolean): number {
      const base = 0.045 + 0.075 * THREE.MathUtils.clamp(weight, 0, 1);
      return (kill ? base * 1.35 + 0.02 : base) * rand(0.85, 1.15);
    },

    /** multiply the game dt by this: < 1 during the perfect-parry slow-mo, easing back to 1 */
    timeScale(): number {
      if (slow <= 0) return 1;
      const k = Math.min(1, slow / (fxTuning.parrySeconds * 0.4)); // last 40%: ease out
      return 1 + (fxTuning.parryScale - 1) * k;
    },

    /** drop all blood decals (world regenerated) */
    clear(): void { decals.clear(); nSched = 0; },

    dispose(): void {
      for (const off of offs) off();
      particles.onLand = null;
      trail.onShed = null;
      decals.dispose();
      flashes.dispose();
      camera.zoom = 1; camera.updateProjectionMatrix();
      P.hurt.value = P.desat.value = 0;
    },

    /** dev: fire a sample event 2.5 m in front of the camera on the game bus (audio hears it too) */
    demo(what: 'hit' | 'heavy' | 'kill' | 'block' | 'parry' | 'hurt' = 'hit', surface: Surface = 'flesh'): void {
      camera.getWorldDirection(_v).setY(0).normalize();
      const p = camera.position.clone().addScaledVector(_v, 2.5);
      p.y = o.ground(p.x, p.z) + 1;
      const d = new THREE.Vector3(-_v.z, 0, _v.x); // camera right: a left-to-right cut
      if (what === 'block' || what === 'parry') gameBus.emit('block', { point: p, perfect: what === 'parry' });
      else if (what === 'hurt') gameBus.emit('playerHurt', { amount: 10, health: 0.5, heavy: true, point: p });
      else {
        const kill = what === 'kill';
        gameBus.emit('hit', { by: 'player', kind: 'enemy', point: p, dir: d, surface, weight: what === 'hit' ? Math.random() * 0.7 : 1, kill });
        if (kill) gameBus.emit('kill', { kind: 'enemy', point: p, dir: d, size: 1, surface });
      }
    },

    /** dev handles */
    director, decals, flashes,
  };
}

export type Fx = ReturnType<typeof createFx>;

/**
 * Dev check (throws on failure): director variety (no variant twice in a row, no frame twice in a row, tiers
 * respected), hit-stop ranges, then every fx module's own check and a 300-hit soak through a private bus
 * (pool caps, decal recycling, pulses decay, dispose unsubscribes). Run in the browser: dbg.fxSelfCheck().
 */
export function fxSelfCheck(): void {
  const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(`fxSelfCheck: ${msg}`); };
  const surfaces: Surface[] = ['flesh', 'wood', 'metal', 'stone', 'bone', 'feather'];

  // director: 100 random hits
  const dir = new Director();
  const seen = new Set<Variant>();
  let prev: Variant | null = null, prevFrame = -1;
  for (let i = 0; i < 100; i++) {
    const w = Math.random(), kill = Math.random() < 0.1, surf = surfaces[i % surfaces.length];
    const v = dir.pick(w, kill, surf);
    assert(v.id !== prev, `variant repeated at hit ${i} (${v.id})`);
    if (v.frame !== undefined) {
      assert(v.frame !== prevFrame, `frame style repeated at hit ${i}`);
      dir.framed(v.frame); prevFrame = v.frame;
    }
    if (tierOf(w, kill) === 0) assert(v.frame === undefined, 'light hits never get an impact frame');
    if (v.bleeds) assert(BLEEDS[surf], 'crimson frame only on surfaces that bleed');
    prev = v.id; seen.add(v.id);
  }
  assert(seen.size >= 6, `variety: ${seen.size} variants in 100 hits`);
  // all-heavy streak: mostly frames (~60%), and still never the same frame twice
  const d2 = new Director();
  let lf = -1, framed = 0;
  for (let i = 0; i < 50; i++) {
    const v = d2.pick(1, true, 'flesh');
    if (v.frame !== undefined) { assert(v.frame !== lf, 'heavy streak repeats a frame'); lf = v.frame; d2.framed(v.frame); framed++; }
  }
  assert(framed > 15, `heavy hits mostly framed (${framed}/50)`);

  shakeSelfCheck(); impactSelfCheck(); trailSelfCheck(); particlesSelfCheck(); decalsSelfCheck();

  // soak: 300 hits + kills + the rest through a private bus
  type H = (e: never) => void;
  const hs: Record<string, H[]> = {};
  const events: Bus = { on: ((t: string, fn: H) => { (hs[t] ??= []).push(fn); return () => hs[t].splice(hs[t].indexOf(fn), 1); }) as Bus['on'] };
  const emit = <K extends keyof GameEvents>(t: K, e: GameEvents[K]) => { for (const fn of hs[t] ?? []) (fn as (e: GameEvents[K]) => void)(e); };
  const scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(55, 1, 0.1, 100);
  cam.position.set(0, 2, 5); cam.updateMatrixWorld();
  const P = { hurt: { value: 0 }, desat: { value: 0 } };
  const ip = { impact: { value: 0 }, speedLines: { value: 0 }, impactCenter: { value: new THREE.Vector2() }, impactStyle: { value: 0 } };
  const particles = new Particles({ ground: () => 0 });
  const trail = new SwordTrail();
  const fx = createFx({ scene, camera: cam, P, ground: () => 0, shake: new Shake(), impact: new ImpactFX(ip, cam), particles, trail, events });
  const pt = new THREE.Vector3(0, 1, 0), dv = new THREE.Vector3(1, 0, 0);
  for (let i = 0; i < 300; i++) {
    const surface = surfaces[i % surfaces.length], w = Math.random(), kill = i % 7 === 0;
    emit('hit', { by: 'player', kind: 'enemy', point: pt, dir: dv, surface, weight: w, kill });
    if (kill) emit('kill', { kind: 'enemy', point: pt, dir: dv, size: 1, surface });
    if (i % 25 === 0) { emit('block', { point: pt, perfect: i % 50 === 0 }); emit('playerHurt', { amount: 10, health: 0.5, heavy: true, point: pt }); }
    fx.update(1 / 60, 1 / 60);
  }
  for (const k of ['blood', 'chips', 'sparks', 'dust', 'feathers', 'embers', 'needles'] as const) {
    assert(particles.live(k) <= 400, `${k} pool within its cap`);
  }
  const s = fx.decals.peek();
  assert(s.splats > 0 && s.splats <= 160, `splats capped (${s.splats})`);
  assert(P.hurt.value > 0, 'hurt pulse shows');
  for (let f = 0; f < 180; f++) fx.update(1 / 60, 1 / 60);
  assert(P.hurt.value === 0 && P.desat.value === 0, 'pulses decay to exactly 0');
  assert(cam.zoom === 1, 'zoom punch settles');
  assert(fx.timeScale() === 1, 'slow-mo ends');
  const t0 = fx.hitstopFor(0, false), t1 = fx.hitstopFor(1, true);
  assert(t0 >= 0.045 * 0.85 - 1e-9 && t0 <= 0.045 * 1.15 + 1e-9 && t1 > t0, 'hit-stop ranges');
  fx.dispose();
  const before = particles.live('blood');
  emit('hit', { by: 'player', kind: 'enemy', point: pt, dir: dv, surface: 'flesh', weight: 1, kill: false });
  assert(particles.live('blood') === before && Object.values(hs).every((l) => l.length === 0), 'dispose unsubscribes');
}
