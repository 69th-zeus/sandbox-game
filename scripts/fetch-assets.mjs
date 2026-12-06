// Downloads the free, no-login source assets into assets-src/ (gitignored).
// Poly Haven (CC0) via its public file API, Mesh2Motion (CC0) clips pinned to one commit.
// Usage: node scripts/fetch-assets.mjs   (re-running skips files that already exist)
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const OUT = 'assets-src';
const RES = '1k';

const MODELS = ['rock_moss_set_01', 'rock_moss_set_02', 'fern_02', 'grass_medium_01', 'tree_stump_01', 'dead_tree_trunk'];
const ALPHA = new Set(['fern_02', 'grass_medium_01']); // shipped glTF has no alpha in the JPG diffuse
const TEXTURES = ['forest_leaves_02', 'leafy_grass', 'dirt_floor'];
const HDRI = 'misty_pines';

const M2M_COMMIT = '342da14956893dab0d2a4687588c2ce09f423e01';
const M2M = `https://raw.githubusercontent.com/Mesh2Motion/mesh2motion-app/${M2M_COMMIT}/static/assets/human`;
const CLIPS = [
  'rest-pose', 'idle-sword', 'walk', 'walk-backwards', 'jog', 'sprint', 'strafe-left', 'strafe-right',
  'jump-start', 'jump-air', 'jump-land', 'roll', 'dodge-back', 'dodge-left', 'dodge-right',
  'sword-regular-a', 'sword-regular-a-rec', 'sword-regular-b', 'sword-regular-b-rec', 'sword-regular-c',
  'sword-block', 'hit-chest', 'hit-knockback', 'death-a', 'chop-tree',
  // M5 / combat variety: knight moves
  'sword-attack', 'sword-attack-rm', 'sword-dash-rm', 'sword-attack-air-vertical', 'jump-attack', 'sword-regular-combo',
  'sword-regular-c-rm', 'one-hand-slash-combo', 'two-handed-horizontal-swing', 'two-handed-overhead-slam',
  'attack-ground-pound', 'kick-front', 'kick-spin', 'spear-thrust', 'dagger-stab', 'shield-dash-rm', 'weapon-draw',
  'weapon-block', 'land-three-point', 'hit-head', 'death-b',
  // undead soldier enemy (retargeted)
  'zombie-walk', 'zombie-run', 'zombie-idle', 'zombie-scratch', 'zombie-yell', 'zombie-rise', 'death-c', 'death-d', 'death-spin-rm',
];

let bytes = 0;
async function get(url, path) {
  try { await stat(path); return; } catch { /* not there yet */ }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const buf = Buffer.from(await r.arrayBuffer());
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, buf);
  bytes += buf.length;
  console.log(`${(buf.length / 1e6).toFixed(2).padStart(6)} MB  ${path}`);
}
const api = async (id) => (await fetch(`https://api.polyhaven.com/files/${id}`)).json();

for (const id of MODELS) {
  const f = await api(id);
  const g = f.gltf[RES].gltf;
  const dir = join(OUT, 'polyhaven', id);
  await get(g.url, join(dir, `${id}.gltf`));
  for (const [rel, inc] of Object.entries(g.include)) await get(inc.url, join(dir, rel));
  if (ALPHA.has(id)) {
    const a = f.Alpha?.[RES]?.png ?? f.Alpha?.[RES]?.jpg;
    if (a) await get(a.url, join(dir, 'textures', `${id}_alpha_${RES}.${a.url.split('.').pop()}`));
  }
}
for (const id of TEXTURES) {
  const f = await api(id);
  const dir = join(OUT, 'polyhaven', id);
  for (const key of ['Diffuse', 'nor_gl', 'arm']) {
    const m = f[key]?.[RES]?.jpg;
    if (m) await get(m.url, join(dir, `${id}_${key.toLowerCase()}_${RES}.jpg`));
  }
}
{
  const f = await api(HDRI);
  await get(f.hdri[RES].hdr.url, join(OUT, 'polyhaven', `${HDRI}_${RES}.hdr`));
}

await get(`${M2M}/skeleton.glb`, join(OUT, 'mesh2motion', 'skeleton.glb'));
for (const c of CLIPS) await get(`${M2M}/animations/${c}.glb`, join(OUT, 'mesh2motion', `${c}.glb`));

console.log(`done, ${(bytes / 1e6).toFixed(1)} MB downloaded`);
