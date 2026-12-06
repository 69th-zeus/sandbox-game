// Builds public/assets/audio/ from assets-src/audio/ (run `node scripts/fetch-audio.mjs` first). Needs ffmpeg on PATH.
// Sources are untrusted data: they only ever reach ffmpeg as execFile arguments (no shell), nothing in assets-src runs.
// SFX: mono, silence-trimmed or sliced at onsets, loudest 400 ms window -> -16 LUFS (peaks soft-limited), Vorbis q3.
// Music: -20 LUFS integrated, stereo Vorbis q3 (~112 kbps). Ambience: calmest 64 s of the forest bed, -28 LUFS,
// its next 4 s crossfaded over its head so it loops seamlessly.
// Writes public/assets/audio/<bank>/<n>.ogg + manifest.json { banks: { bank: [files] }, music: { explore, combat }, loops }.
// Usage: node scripts/build-audio.mjs [--force]   (skips when manifest.json is newer than this script)
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename } from 'node:path';

const SRC = 'assets-src/audio', OUT = 'public/assets/audio';
const SFX_LUFS = -16, MUSIC_LUFS = -20, AMB_LUFS = -28;
const run = promisify(execFile);
const ff = (args, o = {}) => run('ffmpeg', ['-hide_banner', '-nostdin', ...args], { maxBuffer: 1 << 28, ...o });

// ------------------------------------------------------------------ sources
const pad2 = (i) => String(i).padStart(2, '0');
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const bsb = (...ids) => ids.map((id) => `bigsoundbank/bsb-${id}.ogg`);
const wa = (...n) => n.map((x) => `weapons-apparel/sfx/${x}.wav`);
const ts = (...n) => n.map((x) => `tinysized/sfx-cc0/${x}.wav`);
const cr1 = (...n) => n.map((x) => `80-CC0-creature-SFX_0/${x}.ogg`);
const cr2 = (...n) => n.map((x) => `80-CC0-creature-sfx-2/${x}.ogg`);
const mb = (...n) => n.map((x) => `michelbaradari-monsters/monster/${x}.wav`); // CC-BY 3.0
const bear = (...n) => n.map((i) => `bear/flac/bear_0${i}.flac`);
const hit = (...n) => n.map((i) => `independent_nu_ljudbank-hits_and_punches/hits/hit${pad2(i)}.mp3.flac`);
const splat = (...n) => n.map((i) => `independent_nu_ljudbank-wet_squish_slurp_impacts/impsplat/impactsplat${pad2(i)}.mp3.flac`);
const splatter = (...n) => n.map((i) => `independent_nu_ljudbank-extreme_splatter/extreme_splatter/crack${i}.mp3.flac`);
const wood = (...n) => n.map((i) => `independent_nu_ljudbank-wood_crack_hit_destruction/wood_impact/impactwood${pad2(i)}.mp3.flac`);
const crack = (...n) => n.map((i) => `independent_nu_ljudbank-wood_crack_hit_destruction/wood_impact/crack${pad2(i)}.mp3.flac`);
const wet = (...n) => n.map((i) => `wet_breaks/Wet Break ${i}.wav`);
const clash = (...n) => n.map((i) => `weapons-apparel/sfx/sword-knife-clash-${pad2(i)}.wav`);
/** per-source options: rate (<1 = slower + deeper, baked), slice (onset slicer params), take (keep N most typical slices) */
const S = (files, o) => files.map((f) => ({ f, ...o }));

// onset slicer settings: rise dB within `win` frames (10 ms), above floor + thresh dB, min gap s, max slice length s
const STEP_QUICK = { rise: 10, thresh: 14, gap: 0.3, max: 0.5 };
const STEP_SLOW = { rise: 8, thresh: 12, gap: 0.4, max: 0.6 };
const CAW = { rise: 12, thresh: 14, gap: 0.3, max: 0.7 };
const SPLAT = { rise: 15, thresh: 20, gap: 0.35, max: 1.0 };
const GROWL = { rise: 14, thresh: 15, gap: 0.6, max: 2.5 };
const DEER = { rise: 12, thresh: 10, gap: 1.5, max: 2.6, win: 30 };

// Curated by filename, readme, duration, loudness and spectral centroid (low = big creature); nobody listened.
// Skipped on purpose: cute / burp / slime / alien / human / cough creature takes, tinysized duplicates of weapons-apparel.
/** bank -> { max: s cap for whole-file takes (default 2), src: [path | { f, rate, slice, take, minDur, maxDur }] } */
const BANKS = {
  // blade + body
  swing_light: { max: 0.6, src: [...bsb(1797, 1798, 1799, 1802), ...ts('tin-whistle-whoosh-01', 'tin-whistle-whoosh-02', 'tube-plastic-whoosh-01', 'tube-plastic-whoosh-02')] },
  swing_heavy: { max: 1.0, src: [...bsb(1795, 1796, 1800, 1801), ...S(bsb(1797, 1798, 1799), { rate: 0.72 })] },
  cut: { max: 0.6, src: [...bsb('0127'), ...ts('apple-cut-01', 'apple-cut-02', 'apple-cut-03'), ...wa('seax-unsheathe-01', 'seax-unsheathe-03')] },
  hit_flesh: { max: 0.7, src: hit(1, 2, 3, 5, 7, 9, 11, 13, 15, 17) },
  hit_flesh_heavy: { max: 0.9, src: hit(19, 20, 21, 22, 23, 24, 25, 33, 34, 35, 36, 37) },
  gore: { max: 1.0, src: [...splat(...range(1, 8)), ...S(splatter(11, 12), { slice: SPLAT, take: 3 })] },
  bone: { max: 0.9, src: [...wet(...range(1, 10)), ...bsb(1408, 1409)] },
  kick_thump: { max: 0.6, src: bsb(...range(2459, 2468)) },
  body_fall: { max: 1.4, src: bsb(...range(2452, 2456)) },
  player_hurt: { max: 0.7, src: hit(...range(26, 32)) },
  // metal
  hit_metal: { max: 1.0, src: clash(20, 21, 22, 23, 24, 25, 26, 28, 29, 33) },
  block: { max: 1.6, src: clash(6, 7, 8, 10, 11, 12, 17, 27, 32) },
  parry: { max: 1.2, src: [...bsb('0129'), ...wa('sword-table-leg-scrape-02', 'sword-table-leg-scrape-04'), ...clash(41)] },
  // wood (impactwood16-21 are re-exports of 01-06: skipped)
  hit_wood: { max: 1.0, src: [...wood(2, 3, 4), ...crack(5, 7), ...ts('wood-twigs-break-01', 'wood-twigs-break-02')] },
  chop: { max: 1.2, src: wood(7, 10, 11, 12, 13, 14, 15, 22, 23, 24) },
  smash_wood: { max: 3.5, src: wood(1, 5, 6, 8, 9, 25) },
  tree_crack: { max: 2.5, src: crack(...range(1, 10)) },
  tree_fall_thud: { max: 3.0, src: [...S(wood(1, 5, 6), { rate: 0.6 }), ...S(bsb(2456), { rate: 0.5 }), ...S(cr2('stomp_01'), { rate: 0.7 })] },
  // movement foley
  step_grass: { src: [...S(bsb(1254), { slice: STEP_QUICK, take: 10 }), ...S(bsb(1253), { slice: STEP_SLOW, take: 6 })] },
  step_heavy: { max: 0.9, src: [...cr2('stomp_01'), ...S(bsb(1253), { slice: STEP_SLOW, take: 3, rate: 0.55 }), ...S(bsb(2459, 2461), { rate: 0.55 }), ...S(bsb(2455), { rate: 0.7 })] },
  armor: { max: 0.6, src: wa('belt-buckle-02', 'belt-buckle-03', 'belt-buckle-05', 'quiver-leather-squeeze-01', 'quiver-leather-squeeze-02', 'quiver-leather-squeeze-03', 'quiver-leather-squeeze-10', 'quiver-leather-squeeze-12') },
  jump: { max: 0.6, src: wa('boots-leather-jump-01', 'boots-leather-jump-02', 'boots-leather-jump-03') },
  land: { max: 0.5, src: [...wa('boots-leather-step-01', 'boots-leather-step-02', 'boots-leather-step-03', 'boots-leather-step-04'), ...ts('mud-steps-04', 'mud-steps-05')] },
  roll: { max: 0.8, src: wa('sheath-squeeze-04', 'sheath-squeeze-06', 'sheath-squeeze-07', 'quiver-leather-squeeze-06', 'quiver-leather-squeeze-14') },
  // wildlife
  crow_caw: { src: S(bsb(3461, 3462, 3463, 3464), { slice: CAW, take: 4 }) },
  wings: { max: 2.0, src: bsb(2891, 2892, 2893, 2894) },
  deer: { src: S(bsb(3617), { slice: DEER }) },
  creature_death: { max: 1.2, src: [...mb('piggrunt1', 'piggrunt2'), ...S(bsb(3617), { slice: { ...DEER, max: 1.2 }, take: 2, rate: 0.75 })] },
  // enemies
  troll_roar: { src: [...cr1('roar_02', 'monster_04', 'monster_07', 'troll_02'), ...cr2('roar_04', 'roar_05', 'monster_12', 'grunt_07')] },
  troll_hurt: { src: [...cr1('grunt_02', 'troll_01', 'troll_03'), ...cr2('grunt_08', 'grunt_09'), ...mb('painb', 'pains')] },
  troll_death: { src: [...mb('deaths', 'deathb'), ...cr1('weird_05'), ...cr2('die_03')] },
  bear_roar: { src: [...bear(1, 2), ...cr1('monster_03', 'monster_06'), ...cr2('roar_06', 'monster_09', 'grunt_06')] },
  bear_hurt: { src: cr1('hurt_03', 'hurt_04', 'hurt_05', 'grunt_01', 'grunt_03', 'misc_09') },
  bear_death: { src: [...cr2('monster_20', 'weird_06', 'misc_10', 'misc_11', 'weird_07'), ...S(bear(2), { rate: 0.8 })] },
  spider_chitter: { src: [...cr1('bug_01', 'bug_02', 'bug_04'), ...cr2('bug_05', 'bug_06', 'bug_07', 'bug_08', 'bug_09', 'bug_10', 'bug_13')] },
  spider_attack: { src: cr2('attack_01', 'attack_02', 'attack_03', 'attack_04', 'attack_05') },
  spider_hurt: { src: [...cr1('bug_03'), ...cr2('bug_11', 'bug_12', 'monster_16', 'monster_17', 'misc_16')] },
  spider_death: { src: [...cr1('scream_01'), ...cr2('die_02', 'die_04', 'monster_14', 'monster_18', 'monster_19')] },
  undead_growl: { max: 2.5, src: [...S(bsb(2106, 2107, 2108), { slice: GROWL, minDur: 0.8, take: 3 }), ...bsb(2109, 2110)] },
  undead_hurt: { src: [...S(bsb(2106, 2107, 2108), { slice: GROWL, maxDur: 0.75, take: 2 }), ...mb('paind', 'paine', 'painp', 'painr')] },
  undead_death: { src: [...mb('deathd', 'deathe', 'deathr'), ...bsb(2111, 2112)] },
};
const MUSIC = {
  explore: [
    { f: 'music/MemoriesOfStone.mp3', out: 'music/memories_of_stone.ogg' },
    { f: 'music/Balefire.mp3', out: 'music/balefire.ogg', to: 170, fade: 8 }, // it turns loud and chaotic from ~173 s: first half only
  ],
  combat: { f: 'music/Juggernaut.mp3', out: 'music/juggernaut.ogg', to: 214, fade: 2 }, // 214 s: before its tail fade
};
const AMB = { f: 'bigsoundbank/bsb-2749.ogg', out: 'loops/forest.ogg', len: 64, xfade: 4 };

// ------------------------------------------------------------------ analysis (8 kHz mono PCM, 10 ms frames)
const envCache = new Map();
function envelope(f) {
  if (!envCache.has(f)) envCache.set(f, (async () => {
    const { stdout } = await ff(['-v', 'error', '-i', `${SRC}/${f}`, '-ac', '1', '-ar', '8000', '-f', 'f32le', '-'], { encoding: 'buffer' });
    const x = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length));
    const pow = [];
    for (let i = 0; i + 80 <= x.length; i += 80) { let s = 0; for (let j = i; j < i + 80; j++) s += x[j] * x[j]; pow.push(s / 80); }
    const db = (p) => 10 * Math.log10(p + 1e-12);
    const raw = pow.map(db);
    const sm = pow.map((_, i) => { let s = 0, n = 0; for (let j = Math.max(0, i - 2); j <= Math.min(pow.length - 1, i + 2); j++, n++) s += pow[j]; return db(s / n); });
    return { raw, sm, peak: sm.reduce((a, b) => Math.max(a, b), -200) };
  })());
  return envCache.get(f);
}

/** whole take: from the first frame within 40 dB of the peak to the last within 50 dB, capped at `max` s */
function trim({ raw, sm, peak }, max) {
  const a = Math.max(0, raw.findIndex((d) => d > peak - 40) - 1);
  let b = Math.min(sm.length, a + Math.round(max * 100));
  while (b > a + 5 && sm[b - 1] < peak - 50) b--;
  return { ss: a / 100, to: b / 100 + 0.02, capped: b < sm.length && sm[b] > peak - 40 };
}

/** onset slicer: a slice starts at the foot of a fast rise above the floor and ends at the next onset, at `max`, or
 *  where it decays 30 dB under its own peak (searched after the peak) */
function slices({ raw, sm }, { rise, thresh, gap, max, win = 6 }) {
  const floor = [...sm].sort((a, b) => a - b)[Math.floor(sm.length * 0.1)];
  const on = [];
  for (let i = win; i < sm.length; i++) {
    let lo = Infinity; for (let j = i - win; j < i; j++) lo = Math.min(lo, sm[j]);
    if (sm[i] > floor + thresh && sm[i] - lo > rise && (!on.length || i - on.at(-1) > gap * 100)) {
      let j = i; while (j > 0 && raw[j - 1] < raw[j] && raw[j - 1] > lo + 1) j--; // walk back to the foot of the rise
      on.push(j);
    }
  }
  return on.map((s, k) => {
    const lim = Math.min(on[k + 1] ?? sm.length, s + Math.round(max * 100));
    let pk = s; for (let i = s; i < lim; i++) if (sm[i] > sm[pk]) pk = i;
    let e = lim; for (let i = pk; i < lim; i++) if (sm[i] < sm[pk] - 30 || sm[i] < floor + 3) { e = i; break; }
    return { ss: Math.max(0, s / 100 - 0.01), to: e / 100 + 0.02, peak: sm[pk], capped: e === lim && lim < sm.length && sm[lim] > floor + 6 };
  });
}

async function variants(spec) {
  const out = [];
  for (const s of spec.src) {
    const o = typeof s === 'string' ? { f: s } : s;
    const env = await envelope(o.f);
    if (!o.slice) { out.push({ f: o.f, rate: o.rate ?? 1, ...trim(env, spec.max ?? 2) }); continue; }
    let segs = slices(env, o.slice).filter((g) => g.to - g.ss >= (o.minDur ?? 0.12) && g.to - g.ss <= (o.maxDur ?? 99));
    // ponytail: "most typical" = closest to the median slice peak; drops both the odd stick snap and the faint ones
    const med = [...segs].sort((a, b) => a.peak - b.peak)[segs.length >> 1]?.peak;
    segs = segs.sort((a, b) => Math.abs(a.peak - med) - Math.abs(b.peak - med)).slice(0, o.take ?? 99).sort((a, b) => a.ss - b.ss);
    for (const g of segs) out.push({ f: o.f, rate: o.rate ?? 1, ...g });
  }
  return out;
}

// ------------------------------------------------------------------ encode
const loud = (stderr) => {
  const sum = stderr.slice(stderr.lastIndexOf('Summary:'));
  const num = (re, s) => { const m = re.exec(s)?.[1]; return m === undefined || m === '-inf' ? -120 : +m; };
  let maxM = -120;
  for (const m of stderr.matchAll(/ M:\s*(-?[\d.]+)/g)) maxM = Math.max(maxM, +m[1]);
  return { I: num(/I:\s+(-?[\d.]+|-inf) LUFS/, sum), peak: num(/Peak:\s+(-?[\d.]+|-inf) dBFS/, sum), maxM };
};

async function sfx(v, out) {
  const d = (v.to - v.ss) / v.rate;
  const fade = v.capped ? Math.min(0.25, d * 0.4) : Math.min(0.04, d * 0.2);
  const chain = ['aformat=channel_layouts=mono', 'aresample=44100', v.rate !== 1 && `asetrate=${Math.round(44100 * v.rate)},aresample=44100`,
    'afade=t=in:d=0.004', `afade=t=out:st=${(d - fade).toFixed(3)}:d=${fade.toFixed(3)}`].filter(Boolean).join(',');
  const input = ['-ss', v.ss.toFixed(3), '-to', v.to.toFixed(3), '-i', `${SRC}/${v.f}`];
  const { stderr } = await ff([...input, '-af', `${chain},apad=pad_dur=0.4,ebur128=peak=true`, '-f', 'null', '-']);
  const m = loud(stderr);
  // loudest 400 ms to the target, but at most 6 dB into the limiter (transients flatten) and +24 dB (noise).
  // ponytail: very impulsive takes (bsb punches) stay ~10 dB under; the runtime mix gain evens them out
  const gain = Math.min(SFX_LUFS - m.maxM, 4.5 - m.peak, 24);
  await ff(['-y', '-v', 'error', ...input, '-af', `${chain},volume=${gain.toFixed(2)}dB,alimiter=limit=0.84:attack=1:release=40:level=0`,
    '-ac', '1', '-c:a', 'libvorbis', '-q:a', '3', '-map_metadata', '-1', `${OUT}/${out}`]);
}

async function music({ f, out, to = Infinity, fade = 1 }) {
  const t = trim(await envelope(f), 1e9);
  const end = Math.min(t.to, to), d = end - t.ss;
  const chain = `aresample=44100,afade=t=in:d=0.3,afade=t=out:st=${(d - fade).toFixed(2)}:d=${fade}`;
  const input = ['-ss', t.ss.toFixed(2), '-to', end.toFixed(2), '-i', `${SRC}/${f}`];
  const { I } = loud((await ff([...input, '-af', `${chain},ebur128`, '-f', 'null', '-'])).stderr);
  await ff(['-y', '-v', 'error', ...input, '-af', `${chain},volume=${(MUSIC_LUFS - I).toFixed(2)}dB`, '-ac', '2', '-c:a', 'libvorbis', '-q:a', '3', '-map_metadata', '-1', `${OUT}/${out}`]);
  return out;
}

async function ambience({ f, out, len, xfade }) {
  const { sm } = await envelope(f);
  // calmest window: lowest loudest-second (fewest close bird calls), so the loop has no landmark to notice
  const sec = []; for (let i = 0; i + 100 <= sm.length; i += 100) sec.push(Math.max(...sm.slice(i, i + 100)));
  let t0 = 5, best = Infinity;
  for (let s = 5; s + len + xfade + 5 < sec.length; s++) { const m = Math.max(...sec.slice(s, s + len + xfade)); if (m < best) { best = m; t0 = s; } }
  const { I } = loud((await ff(['-ss', String(t0), '-t', String(len), '-i', `${SRC}/${f}`, '-af', 'ebur128', '-f', 'null', '-'])).stderr);
  // head+body [t0, t0+len] with the following xfade s (the tail) crossfaded over its start: output ends where it begins
  const g = `[0:a]atrim=${t0}:${t0 + len},asetpts=PTS-STARTPTS[body];[0:a]atrim=${t0 + len}:${t0 + len + xfade + 0.1},asetpts=PTS-STARTPTS[tail];` +
    `[tail][body]acrossfade=d=${xfade}:c1=qsin:c2=qsin,aresample=44100,volume=${(AMB_LUFS - I).toFixed(2)}dB[o]`;
  await ff(['-y', '-v', 'error', '-i', `${SRC}/${f}`, '-filter_complex', g, '-map', '[o]', '-c:a', 'libvorbis', '-q:a', '2', '-map_metadata', '-1', `${OUT}/${out}`]);
  return { out, t0 };
}

// ------------------------------------------------------------------ main
const sizeOf = async (p) => (await stat(p)).size;
const kb = (b) => `${(b / 1024).toFixed(0)} KB`;

const manifestPath = `${OUT}/manifest.json`;
const fresh = await stat(manifestPath).then(async (m) => m.mtimeMs > (await stat(new URL(import.meta.url))).mtimeMs, () => false);
if (fresh && !process.argv.includes('--force')) {
  const m = JSON.parse(await readFile(manifestPath, 'utf8'));
  console.log(`up to date (${Object.keys(m.banks).length} banks); --force rebuilds`);
  process.exit(0);
}

for (const spec of [...Object.values(BANKS).flatMap((b) => b.src), ...MUSIC.explore, MUSIC.combat, AMB]) {
  const f = typeof spec === 'string' ? spec : spec.f;
  await stat(`${SRC}/${f}`).catch(() => { throw new Error(`missing ${SRC}/${f}: run node scripts/fetch-audio.mjs`); });
}
await rm(OUT, { recursive: true, force: true });
for (const d of [...Object.keys(BANKS), 'music', 'loops']) await mkdir(`${OUT}/${d}`, { recursive: true });

const jobs = [], banks = {}, used = {};
for (const [name, spec] of Object.entries(BANKS)) {
  const vs = await variants(spec);
  if (!vs.length) throw new Error(`bank ${name} came out empty`);
  banks[name] = vs.map((_, i) => `${name}/${i}.ogg`);
  used[name] = vs;
  vs.forEach((v, i) => jobs.push(() => sfx(v, banks[name][i])));
}
let amb;
jobs.push(...MUSIC.explore.map((m) => () => music(m)), () => music(MUSIC.combat), async () => { amb = await ambience(AMB); });
const q = jobs.slice();
await Promise.all(Array.from({ length: Math.max(2, availableParallelism() - 1) }, async () => { while (q.length) await q.shift()(); }));

const manifest = { banks, music: { explore: MUSIC.explore.map((m) => m.out), combat: MUSIC.combat.out }, loops: { forest: AMB.out } };
await writeFile(manifestPath, JSON.stringify(manifest, null, 1));

let total = 0;
for (const [name, files] of Object.entries(banks)) {
  let b = 0; for (const f of files) b += await sizeOf(`${OUT}/${f}`);
  total += b;
  const src = {};
  for (const v of used[name]) { const k = basename(v.f).replace(/\.(mp3\.flac|ogg|wav|flac)$/, '') + (v.rate !== 1 ? `@${v.rate}` : ''); src[k] = (src[k] ?? 0) + 1; }
  console.log(`${name.padEnd(16)} ${String(files.length).padStart(2)}  ${kb(b).padStart(7)}  ${Object.entries(src).map(([k, n]) => (n > 1 ? `${k} x${n}` : k)).join(', ')}`);
}
for (const f of [...manifest.music.explore, manifest.music.combat, AMB.out]) {
  const b = await sizeOf(`${OUT}/${f}`); total += b;
  console.log(`${f.padEnd(28)} ${(b / 1e6).toFixed(2)} MB${f === AMB.out ? `  (bsb-2749 from ${amb.t0} s)` : ''}`);
}
console.log(`total ${(total / 1e6).toFixed(2)} MB in ${Object.values(banks).flat().length} sfx + ${MUSIC.explore.length + 1} music + 1 loop -> ${OUT}`);
