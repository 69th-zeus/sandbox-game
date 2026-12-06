import { bus as gameBus } from '../game/events';
import { assetUrl } from '../assets';
import { bag, limiter } from './pick';

// WebAudio engine: banks of one-shot variants (built by scripts/build-audio.mjs into public/assets/audio/), streamed
// music, a looping forest bed. Subscribes to the game bus; gameplay never imports it.
//
//   master gain -> compressor (limiter-ish) -> speakers
//     sfx gain      <- one-shots (gain -> panner)
//     ambience gain <- forest loop + distant crows / wings
//     music gain    <- duck gain <- explore gain (MemoriesOfStone / Balefire) + combat gain (Juggernaut)

type Manifest = { banks: Record<string, string[]>; music: { explore: string[]; combat: string }; loops: { forest: string } };
type Bus = Pick<typeof gameBus, 'on'>;
type Vec = { x: number; y: number; z: number };

export interface PlayOpts {
  /** world position: positional (equal-power pan, inverse rolloff); omit for a 2D sound */
  pos?: Vec;
  /** multiplies the bank gain */
  gain?: number;
  /** playback-rate multiplier on top of the bank's pitch and jitter (<1 = heavier) */
  pitch?: number;
  /** s from now */
  delay?: number;
  /** panner refDistance override (m): full volume inside it, then 1/d */
  ref?: number;
  /** play on the ambience bus instead of sfx */
  amb?: boolean;
}

/** per bank: gain, base pitch, +-pitch jitter, voice cap, retrigger cooldown (s), panner refDistance (m) */
type Mix = { gain: number; pitch: number; jit: number; voices: number; cd: number; ref: number };
const MIX_DEFAULT: Mix = { gain: 1, pitch: 1, jit: 0.05, voices: 4, cd: 0.03, ref: 4 };
// ponytail: tuned by numbers (all takes sit near -16 LUFS at their loudest), not by ear: retune here
const MIX: Record<string, Partial<Mix>> = {
  swing_light: { gain: 0.5, jit: 0.07 }, swing_heavy: { gain: 0.65, jit: 0.06 },
  cut: { gain: 0.55 }, hit_flesh: { gain: 0.8, voices: 3 }, hit_flesh_heavy: { gain: 0.95, voices: 3, jit: 0.06 },
  gore: { gain: 0.6, voices: 3 }, bone: { gain: 0.6, voices: 2 }, kick_thump: { gain: 1.8 }, // thumps: ~10 dB quieter takes
  body_fall: { gain: 0.8, ref: 5 }, player_hurt: { gain: 0.8, voices: 2 },
  hit_metal: { gain: 0.55, voices: 3 }, block: { gain: 0.6, voices: 2 }, parry: { gain: 0.45, voices: 2 },
  hit_wood: { gain: 0.7 }, chop: { gain: 0.8, voices: 2 }, smash_wood: { gain: 0.8, voices: 2, ref: 6 },
  tree_crack: { gain: 0.8, voices: 2, ref: 10 }, tree_fall_thud: { gain: 1, voices: 2, ref: 14, jit: 0.04 },
  step_grass: { gain: 0.3, voices: 4, cd: 0.04, jit: 0.08, ref: 3 }, step_heavy: { gain: 0.7, voices: 4, cd: 0.08, ref: 8 },
  armor: { gain: 0.2, voices: 3, cd: 0.05, jit: 0.08 }, jump: { gain: 0.4 }, land: { gain: 0.5 }, roll: { gain: 0.4 },
  crow_caw: { gain: 0.5, ref: 12, voices: 3, cd: 0.15, jit: 0.06 }, wings: { gain: 0.45, ref: 8 },
  deer: { gain: 0.3, pitch: 0.82, ref: 20, voices: 1, cd: 4 }, // shrill sika whistle: low, rare
  creature_death: { gain: 0.6, ref: 8 },
  troll_roar: { pitch: 0.78, ref: 14, voices: 2, cd: 0.5 }, troll_hurt: { gain: 0.85, pitch: 0.8, ref: 10, voices: 2, cd: 0.25 },
  troll_death: { pitch: 0.75, ref: 14, voices: 2 },
  bear_roar: { pitch: 0.9, ref: 14, voices: 2, cd: 0.5 }, bear_hurt: { gain: 0.8, pitch: 0.85, ref: 10, voices: 2, cd: 0.25 },
  bear_death: { gain: 0.95, pitch: 0.85, ref: 12 },
  spider_chitter: { gain: 0.5, ref: 8, voices: 3, cd: 0.08, jit: 0.1 }, spider_attack: { gain: 0.7, ref: 8 },
  spider_hurt: { gain: 0.7, pitch: 0.9, ref: 8, voices: 2, cd: 0.2 }, spider_death: { gain: 0.8, pitch: 0.85, ref: 10 },
  undead_growl: { gain: 0.8, ref: 10, voices: 3, cd: 0.4 }, undead_hurt: { gain: 0.8, ref: 8, voices: 2, cd: 0.2 },
  undead_death: { gain: 0.9, ref: 10 },
};
/** decoded right after unlock so the first swing / hit / step isn't silent */
const PREFETCH = ['swing_light', 'swing_heavy', 'cut', 'hit_flesh', 'hit_flesh_heavy', 'gore', 'bone', 'kick_thump', 'body_fall',
  'player_hurt', 'hit_metal', 'block', 'parry', 'hit_wood', 'chop', 'step_grass', 'armor', 'jump', 'land', 'roll'];
const SPECIES = ['troll', 'bear', 'spider', 'undead'] as const;
type Species = (typeof SPECIES)[number];
const speciesOf = (kind: string) => SPECIES.find((s) => kind.includes(s));
const isDeer = (kind: string) => /deer|elk|doe/.test(kind);
const COMBAT_IN = 34; // s into Juggernaut: its quiet build-up ends, a fight starts on the drums
const MAX_VOICES = 48;
const rand = (a: number, b: number) => a + Math.random() * (b - a);

export type Audio = Awaited<ReturnType<typeof createAudio>>;

/**
 * Loads the manifest (no AudioContext yet: browsers want a user gesture). The first pointerdown / keydown, or
 * unlock(), creates the context, starts the forest bed and prefetches the combat banks. Without built assets it runs
 * silent. Call update(camera) every frame; `params` (0..1 + mute) is live.
 */
export async function createAudio(events: Bus = gameBus) {
  const params = { master: 0.8, music: 0.55, sfx: 0.9, ambience: 0.7, mute: false };
  const manifest = await fetch(assetUrl('audio/manifest.json')).then((r) => r.json() as Promise<Manifest>).catch(() => null);
  if (!manifest) console.warn('audio: public/assets/audio/manifest.json missing (node scripts/build-audio.mjs), running silent');
  else for (const k of Object.keys(MIX)) if (!manifest.banks[k]) console.warn(`audio: bank ${k} not in the manifest`);

  let ctx: AudioContext | null = null;
  let master: GainNode, sfx: GainNode, amb: GainNode, music: GainNode, duckG: GainNode, exploreG: GainNode, combatG: GainNode;
  let explore: HTMLAudioElement[] = [], combat: HTMLAudioElement | null = null, playing: HTMLAudioElement | null = null;
  let nextExplore = 0, exploreIdx = 0, nextStinger = 0, applied = '', live = 0;
  let engaged = false, calmAt = 0, inFight = false, fightEnd = -1e9;
  let lastAttack = '', lastAttackT = -1;
  const L = { x: 0, y: 0, z: 0 }; // listener position, for distance culling
  const banks = new Map<string, { bufs: AudioBuffer[] | null; next: () => number; admit: ReturnType<typeof limiter>; mix: Mix; pending?: { o: PlayOpts; t: number } }>();
  const now = () => ctx?.currentTime ?? 0;

  const gain = (to: AudioNode, v = 1) => { const g = ctx!.createGain(); g.gain.value = v; g.connect(to); return g; };
  const ramp = (p: AudioParam, v: number, d: number) => { const t = now(); p.cancelScheduledValues(t); p.setValueAtTime(p.value, t); p.linearRampToValueAtTime(v, t + d); };
  const decode = async (f: string) => ctx!.decodeAudioData(await (await fetch(assetUrl(`audio/${f}`))).arrayBuffer());

  function init() {
    const c = (ctx = new AudioContext({ latencyHint: 'interactive' }));
    const comp = new DynamicsCompressorNode(c, { threshold: -10, knee: 6, ratio: 12, attack: 0.003, release: 0.25 });
    comp.connect(c.destination);
    master = gain(comp); sfx = gain(master); amb = gain(master); music = gain(master);
    duckG = gain(music); exploreG = gain(duckG); combatG = gain(duckG, 0);
    // ponytail: HTMLAudioElement streams (never decode 5 min of PCM); the explore track keeps playing under combat at 0 gain
    const track = (url: string, to: AudioNode, preload: HTMLMediaElement['preload'] = 'metadata') => { const a = new Audio(assetUrl(`audio/${url}`)); a.preload = preload; c.createMediaElementSource(a).connect(to); return a; };
    explore = manifest!.music.explore.map((u) => track(u, exploreG));
    for (const a of explore) a.addEventListener('ended', () => { playing = null; nextExplore = now() + rand(25, 70); }); // silence between tracks
    combat = track(manifest!.music.combat, combatG, 'auto'); // buffered: a fight shouldn't wait for the network
    combat.loop = true;
    nextExplore = c.currentTime + 8;
    nextStinger = c.currentTime + rand(6, 14);
    void decode(manifest!.loops.forest).then((buf) => {
      const src = new AudioBufferSourceNode(c, { buffer: buf, loop: true }), g = gain(amb, 0);
      src.connect(g); src.start(); ramp(g.gain, 1, 4);
    }).catch((e) => console.warn('audio: forest loop', e));
    for (const b of PREFETCH) bank(b);
  }

  function unlock() {
    if (!manifest) return;
    if (!ctx) init();
    if (ctx!.state === 'suspended' && !document.hidden) void ctx!.resume();
  }
  const onVisibility = () => { if (ctx) void (document.hidden ? ctx.suspend() : ctx.resume()); };
  for (const ev of ['pointerdown', 'keydown'] as const) addEventListener(ev, unlock, true);
  document.addEventListener('visibilitychange', onVisibility);

  function bank(name: string) {
    let b = banks.get(name);
    const files = manifest?.banks[name];
    if (b || !files || !ctx) return b;
    const mix = { ...MIX_DEFAULT, ...MIX[name] };
    const nb = { bufs: null as AudioBuffer[] | null, next: () => 0, admit: limiter(mix.voices, mix.cd), mix, pending: undefined as { o: PlayOpts; t: number } | undefined };
    banks.set(name, (b = nb));
    Promise.all(files.map(decode)).then((bufs) => {
      nb.bufs = bufs; nb.next = bag(bufs.length);
      const p = nb.pending; nb.pending = undefined;
      if (p && now() - p.t < 0.3) play(name, p.o); // first use: play it if it's still timely
    }).catch((e) => console.warn(`audio: bank ${name}`, e));
    return b;
  }

  function play(name: string, o: PlayOpts = {}) {
    if (!ctx || ctx.state !== 'running') return;
    const b = bank(name);
    if (!b) return;
    if (!b.bufs) { b.pending = { o: { ...o, pos: o.pos && { x: o.pos.x, y: o.pos.y, z: o.pos.z } }, t: now() }; return; }
    const m = b.mix, ref = o.ref ?? m.ref, pos = o.pos;
    if (pos && ref / Math.max(ref, Math.hypot(pos.x - L.x, pos.y - L.y, pos.z - L.z)) < 0.02) return; // < -34 dB: skip the voice
    if (live >= MAX_VOICES) return;
    const buf = b.bufs[b.next()];
    const rate = m.pitch * (o.pitch ?? 1) * (1 + (Math.random() * 2 - 1) * m.jit);
    const t = now() + (o.delay ?? 0), c = ctx;
    const g = new GainNode(c, { gain: m.gain * (o.gain ?? 1) * rand(0.85, 1.15) });
    let src: AudioBufferSourceNode | null = null;
    if (!b.admit(t, buf.duration / rate, () => { const s = Math.max(c.currentTime, t); g.gain.setTargetAtTime(0, s, 0.02); src?.stop(s + 0.1); })) return;
    src = new AudioBufferSourceNode(c, { buffer: buf, playbackRate: rate });
    const out: AudioNode = pos
      ? new PannerNode(c, { panningModel: 'equalpower', distanceModel: 'inverse', refDistance: ref, maxDistance: 1000, rolloffFactor: 1, positionX: pos.x, positionY: pos.y, positionZ: pos.z })
      : g;
    if (out !== g) g.connect(out);
    out.connect(o.amb ? amb : sfx);
    src.connect(g);
    src.onended = () => { live--; out.disconnect(); g.disconnect(); };
    src.start(t);
    live++;
  }

  /** music dips under a kill / heavy blow, then breathes back */
  let duckV = 1, duckUntil = 0; // the duck being held: a shallower one mustn't cut a deeper kill / death duck short
  function duck(depth: number, hold = 0.25) {
    if (!ctx) return;
    const t = now(), p = duckG.gain;
    if (t < duckUntil && depth > duckV) return; // equal depth still extends the hold (back-to-back kills)
    duckV = depth; duckUntil = t + 0.04 + hold;
    p.cancelScheduledValues(t); p.setValueAtTime(p.value, t); p.linearRampToValueAtTime(depth, t + 0.04); p.setTargetAtTime(1, t + 0.04 + hold, 0.5);
  }

  function caws(pos: Vec, ambient: boolean) {
    for (let i = 0, d = 0, n = 1 + Math.floor(Math.random() * 3); i < n; i++, d += rand(0.35, 0.6)) play('crow_caw', { pos, delay: d, amb: ambient });
  }

  // ponytail: combat hits say kind 'enemy', not the species: take the nearest enemy heard in the last 10 s.
  // Upgrade: put the species in the hit event (combat Target) and speciesOf(e.kind) answers directly.
  const seen: { s: Species; x: number; z: number; t: number }[] = [];
  const saw = (kind: string, p: Vec) => {
    const s = speciesOf(kind);
    if (!s) return;
    const t = performance.now() / 1000;
    let i = seen.findIndex((e) => Math.hypot(e.x - p.x, e.z - p.z) < 1.5 || t - e.t > 10);
    if (i < 0) i = seen.length < 16 ? seen.length : 0;
    seen[i] = { s, x: p.x, z: p.z, t };
  };
  const nearest = (p: Vec) => {
    const t = performance.now() / 1000;
    let best: Species | undefined, bd = 3.5;
    for (const e of seen) { const d = Math.hypot(e.x - p.x, e.z - p.z); if (d < bd && t - e.t < 10) { bd = d; best = e.s; } }
    return best;
  };

  const ALERT: Record<Species, string> = { troll: 'troll_roar', bear: 'bear_roar', spider: 'spider_chitter', undead: 'undead_growl' };
  const off = [
    events.on('swing', (e) => {
      if (e.by === 'enemy') saw(e.attack, e.pos);
      else { lastAttack = e.attack; lastAttackT = now(); }
      const heavy = e.weight >= 0.55;
      play(heavy ? 'swing_heavy' : 'swing_light', { pos: e.pos, gain: 0.7 + 0.5 * e.weight, pitch: (1.08 - 0.2 * e.weight) * (e.by === 'enemy' ? 0.8 : 1) });
      if (e.by === 'player') play('armor', { pos: e.pos, gain: 0.5 + 0.7 * e.weight });
      if (e.attack === 'ground-pound') { play('step_heavy', { pos: e.pos, gain: 1.4, pitch: 0.75, delay: 0.1 }); play('kick_thump', { pos: e.pos, pitch: 0.7, delay: 0.1 }); }
    }),
    events.on('hit', (e) => {
      const w = e.weight, p = e.point, low = 1.04 - 0.14 * w, heavy = w >= 0.6 || e.kill;
      const blunt = e.by === 'player' && /kick|pound/.test(lastAttack) && now() - lastAttackT < 0.8;
      switch (e.surface) {
        case 'flesh':
          if (blunt) play('kick_thump', { pos: p, gain: 0.8 + 0.4 * w, pitch: low });
          else play('cut', { pos: p, gain: 0.6 + 0.4 * w, pitch: low });
          play(heavy ? 'hit_flesh_heavy' : 'hit_flesh', { pos: p, gain: 0.75 + 0.35 * w, pitch: low });
          if (w >= 0.45 && !blunt) play('gore', { pos: p, gain: 0.25 + 0.5 * w, delay: 0.015 });
          if (heavy) play('bone', { pos: p, gain: 0.4 + 0.5 * w, delay: 0.01 });
          break;
        case 'bone': // spider chitin, skeletons
          play(blunt ? 'kick_thump' : 'cut', { pos: p, gain: 0.5, pitch: low });
          play('bone', { pos: p, gain: 0.6 + 0.4 * w });
          play('hit_flesh', { pos: p, gain: 0.5, pitch: low });
          break;
        case 'wood':
          play(e.kind === 'tree' ? 'chop' : 'hit_wood', { pos: p, gain: 0.7 + 0.4 * w, pitch: low });
          if (heavy && e.kind === 'tree') play('tree_crack', { pos: p, gain: 0.3, pitch: 1.2 });
          break;
        case 'metal': // enemy blows land on the knight's armour as metal
          play('hit_metal', { pos: p, gain: e.by === 'enemy' ? 0.5 : 0.7 + 0.3 * w, pitch: low * (e.by === 'enemy' ? 0.8 : 1) });
          if (heavy) play('kick_thump', { pos: p, gain: 0.6, pitch: 0.8 });
          break;
        case 'stone': // ponytail: no stone takes; a low dull clank on a thump
          play('hit_metal', { pos: p, gain: 0.35, pitch: 0.6 });
          play('kick_thump', { pos: p, gain: 0.8, pitch: 0.85 });
          break;
        case 'feather':
          play('kick_thump', { pos: p, gain: 0.4, pitch: 1.3 });
          play('wings', { pos: p, gain: 0.7, pitch: 1.1 });
          break;
      }
      const s = e.by === 'player' && !e.kill ? speciesOf(e.kind) ?? nearest(p) : undefined;
      if (s && Math.random() < 0.45 + w) play(`${s}_hurt`, { pos: p, delay: rand(0.04, 0.12), gain: 0.75 + 0.25 * w });
      if (w >= 0.75) duck(0.7);
    }),
    events.on('kill', (e) => {
      const p = e.point, s = speciesOf(e.kind), size = Math.min(2, Math.max(0.3, e.size)), wet = e.surface === 'flesh' || e.surface === 'bone';
      if (wet) { play('gore', { pos: p }); play('bone', { pos: p, delay: 0.03 }); }
      if (e.surface === 'feather') { play('wings', { pos: p }); play('crow_caw', { pos: p, pitch: 1.15 }); }
      else if (s) play(`${s}_death`, { pos: p, delay: rand(0.06, 0.16) });
      else if (isDeer(e.kind)) play('creature_death', { pos: p, delay: 0.05 });
      if (wet) {
        const fall = rand(0.4, 0.8);
        play('body_fall', { pos: p, delay: fall, pitch: 1.15 - 0.2 * size, gain: 0.6 + 0.3 * size });
        if (size >= 1.3) play('step_heavy', { pos: p, delay: fall + 0.05, pitch: 0.8, gain: 1.2 }); // troll / bear: the ground shakes
      }
      duck(0.55, 0.6);
    }),
    events.on('block', (e) => {
      play('block', { pos: e.point, pitch: e.perfect ? 1.15 : 0.95, gain: e.perfect ? 1 : 0.85 });
      if (e.perfect) { play('parry', { pos: e.point, pitch: 1.1 }); play('hit_metal', { pos: e.point, pitch: 1.25, gain: 0.6 }); } // brighter ring
      else play('kick_thump', { pos: e.point, gain: 0.5, pitch: 0.8 });
    }),
    events.on('playerHurt', (e) => {
      play('player_hurt', { pos: e.point, gain: e.heavy ? 1 : 0.75, pitch: e.heavy ? 0.9 : 1 });
      play('armor', { pos: e.point, gain: 2 });
      if (e.heavy) { play('hit_flesh_heavy', { pos: e.point, gain: 0.5, pitch: 0.9 }); duck(0.6); }
    }),
    events.on('playerDeath', (e) => {
      play('body_fall', { pos: e.pos, delay: 0.5, pitch: 0.9 });
      play('armor', { pos: e.pos, delay: 0.5, gain: 2.5 });
      duck(0.25, 2.5);
    }),
    events.on('step', (e) => {
      if (e.who === 'player') { play('step_grass', { pos: e.pos, gain: e.run ? 1 : 0.75 }); if (e.run && Math.random() < 0.5) play('armor', { pos: e.pos, gain: 0.5 }); return; }
      saw(e.kind, e.pos);
      const s = speciesOf(e.kind);
      if (s === 'troll' || s === 'bear') play('step_heavy', { pos: e.pos, gain: s === 'troll' ? 1 : 0.55, pitch: s === 'troll' ? 0.85 : 1.05 });
      else if (s === 'spider') { play('step_grass', { pos: e.pos, gain: 0.35, pitch: 1.5 }); if (Math.random() < 0.06) play('spider_chitter', { pos: e.pos }); }
      else if (s === 'undead') { play('step_grass', { pos: e.pos, gain: 0.6, pitch: 0.92 }); play('armor', { pos: e.pos, gain: 0.5, pitch: 0.85 }); }
      else play('step_grass', { pos: e.pos, gain: 0.3, pitch: 1.15 });
    }),
    events.on('jump', (e) => { play('jump', { pos: e.pos }); play('armor', { pos: e.pos, gain: 0.8 }); }),
    events.on('land', (e) => {
      play('land', { pos: e.pos, gain: e.hard ? 1 : 0.7 });
      play('armor', { pos: e.pos, gain: e.hard ? 1.2 : 0.6 });
      if (e.hard) play('body_fall', { pos: e.pos, gain: 0.35, pitch: 1.25 });
    }),
    events.on('roll', (e) => { play('roll', { pos: e.pos }); play('armor', { pos: e.pos, gain: 0.9, delay: 0.1 }); play('kick_thump', { pos: e.pos, gain: 0.5, pitch: 0.75, delay: 0.12 }); }),
    events.on('treeFall', (e) => {
      const t = Math.min(2.5, Math.max(1.5, 1.1 + 0.07 * e.height)); // topple time grows with height
      play('tree_crack', { pos: e.pos });
      play('smash_wood', { pos: e.pos, delay: t - 0.15, gain: 0.45, pitch: 0.8, ref: 12 }); // branches
      play('tree_fall_thud', { pos: e.pos, delay: t });
    }),
    events.on('smash', (e) => { play('smash_wood', { pos: e.pos }); play('hit_wood', { pos: e.pos, gain: 0.6 }); }),
    events.on('enemyAlert', (e) => {
      saw(e.kind, e.pos);
      const s = speciesOf(e.kind);
      if (s) play(ALERT[s], { pos: e.pos, gain: 1.1 });
      if (s === 'spider') play('spider_attack', { pos: e.pos, delay: 0.25 });
    }),
    events.on('enemyWindup', (e) => {
      saw(e.kind, e.pos);
      const s = speciesOf(e.kind);
      if (!s) return;
      const b = s === 'spider' ? 'spider_attack' : s === 'undead' ? (e.heavy ? 'undead_growl' : 'undead_hurt') : e.heavy ? `${s}_roar` : `${s}_hurt`;
      play(b, { pos: e.pos, gain: 0.85, pitch: e.heavy ? 0.92 : 1 });
    }),
    events.on('creature', (e) => {
      if (e.kind.includes('crow')) { if (/caw|call/.test(e.action)) caws(e.pos, false); else { play('wings', { pos: e.pos }); if (Math.random() < 0.5) caws(e.pos, false); } }
      else if (isDeer(e.kind) && (/call|alarm|flee/.test(e.action) || Math.random() < 0.3)) play('deer', { pos: e.pos }); // bank cooldown keeps it rare
    }),
    events.on('engaged', (e) => { engaged = e.on; if (!e.on) calmAt = now() + 4; }),
  ];

  return {
    params,
    unlock,
    play,
    /** listener follows the camera; music / ambience scheduling. Call every frame. */
    update(camera: { matrixWorld: { elements: ArrayLike<number> } }, _dt?: number) {
      if (!ctx || ctx.state !== 'running') return;
      const e = camera.matrixWorld.elements, l = ctx.listener, t = ctx.currentTime;
      L.x = e[12]; L.y = e[13]; L.z = e[14];
      if (l.positionX) { // Firefox has no listener AudioParams
        l.positionX.value = L.x; l.positionY.value = L.y; l.positionZ.value = L.z;
        l.forwardX.value = -e[8]; l.forwardY.value = -e[9]; l.forwardZ.value = -e[10];
        l.upX.value = e[4]; l.upY.value = e[5]; l.upZ.value = e[6];
      } else { l.setPosition(L.x, L.y, L.z); l.setOrientation(-e[8], -e[9], -e[10], e[4], e[5], e[6]); }

      const key = `${params.master}|${params.music}|${params.sfx}|${params.ambience}|${params.mute}`;
      if (key !== applied) {
        applied = key;
        master.gain.setTargetAtTime(params.mute ? 0 : params.master, t, 0.05);
        music.gain.setTargetAtTime(params.music, t, 0.05); sfx.gain.setTargetAtTime(params.sfx, t, 0.05); amb.gain.setTargetAtTime(params.ambience, t, 0.05);
      }

      // music: explore tracks alternate with silence between; combat crossfades in fast, out 4 s after the fight
      if (!playing && t >= nextExplore && explore.length) { playing = explore[exploreIdx++ % explore.length]; playing.currentTime = 0; void playing.play().catch(() => {}); }
      const fight = engaged || t < calmAt;
      if (fight !== inFight && combat) {
        inFight = fight;
        if (fight) { if (t - fightEnd > 60) combat.currentTime = COMBAT_IN; void combat.play().catch(() => {}); ramp(combatG.gain, 1, 1.5); ramp(exploreG.gain, 0, 1.5); }
        else { fightEnd = t; ramp(combatG.gain, 0, 3); ramp(exploreG.gain, 1, 5); }
      }
      if (!inFight && combat && !combat.paused && t > fightEnd + 3.2) combat.pause();

      // ambience: a distant crow (or wings) somewhere around the listener every 8-25 s
      if (t >= nextStinger) {
        nextStinger = t + rand(8, 25);
        const a = Math.random() * Math.PI * 2, d = rand(15, 40), p = { x: L.x + Math.cos(a) * d, y: L.y + rand(4, 12), z: L.z + Math.sin(a) * d };
        if (Math.random() < 0.7) caws(p, true); else play('wings', { pos: p, amb: true, gain: 0.8 });
      }
    },
    dispose() {
      for (const f of off) f();
      for (const ev of ['pointerdown', 'keydown'] as const) removeEventListener(ev, unlock, true);
      document.removeEventListener('visibilitychange', onVisibility);
      for (const a of [...explore, combat]) a?.pause();
      void ctx?.close();
      ctx = null;
    },
  };
}
