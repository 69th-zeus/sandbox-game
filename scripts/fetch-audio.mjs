// Downloads the approved audio sources into assets-src/audio/ (gitignored). Re-running skips files already there.
// Archives are extracted with Windows' bsdtar (libarchive: zip + 7z) into their own folder each.
// Licenses: Scott Buckley music CC-BY 4.0; Michel Baradari monsters CC-BY 3.0; everything else CC0 (see CREDITS.md).
// Usage: node scripts/fetch-audio.mjs
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, basename } from 'node:path';

const OUT = 'assets-src/audio';
const OGA = 'https://opengameart.org/sites/default/files';
const SB = 'https://www.scottbuckley.com.au/library/wp-content/uploads';
const BSB = (id) => `https://bigsoundbank.com/UPLOAD/ogg/${id}.ogg`;
const TAR = 'C:/Windows/System32/tar.exe';

const FILES = {
  music: [`${SB}/2026/02/MemoriesOfStone.mp3`, `${SB}/2023/06/Balefire.mp3`, `${SB}/2022/07/Juggernaut.mp3`],
  archives: [
    `${OGA}/tinysized.zip`, `${OGA}/weapons-apparel.zip`, `${OGA}/wet_breaks.zip`,
    `${OGA}/independent_nu_ljudbank-hits_and_punches.7z`, `${OGA}/independent_nu_ljudbank-wet_squish_slurp_impacts.7z`,
    `${OGA}/independent_nu_ljudbank-extreme_splatter.7z`, `${OGA}/independent_nu_ljudbank-wood_crack_hit_destruction.7z`,
    `${OGA}/80-CC0-creature-SFX_0.zip`, `${OGA}/80-CC0-creature-sfx-2.zip`, `${OGA}/bear.zip`, `${OGA}/michelbaradari-monsters.7z`,
  ],
  // bigsoundbank.com (CC0): body falls, punches, whooshes, bone cracks, sword cut / slide, forest bed, crows, wings,
  // deer call, zombie growls, grass steps
  bigsoundbank: [
    2452, 2453, 2454, 2455, 2456, 2459, 2460, 2461, 2462, 2463, 2464, 2465, 2466, 2467, 2468,
    1795, 1796, 1797, 1798, 1799, 1800, 1801, 1802, 1408, 1409, '0127', '0129',
    2749, 3461, 3462, 3463, 3464, 3465, 2891, 2892, 2893, 2894, 3617, 2106, 2107, 2108, 2109, 2110, 2111, 2112, 1253, 1254,
  ].map(BSB),
};

let bytes = 0;
async function get(url, path) {
  try { await stat(path); return false; } catch { /* not there yet */ }
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; asset-fetch)' } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const type = r.headers.get('content-type') ?? '';
  if (type.includes('text/html')) throw new Error(`got an HTML page instead of a file: ${url}`);
  const buf = Buffer.from(await r.arrayBuffer());
  await writeFile(path, buf);
  bytes += buf.length;
  console.log(`${(buf.length / 1e6).toFixed(2).padStart(6)} MB  ${path}`);
  return true;
}

for (const dir of ['music', 'archives', 'bigsoundbank']) await mkdir(join(OUT, dir), { recursive: true });
for (const u of FILES.music) await get(u, join(OUT, 'music', basename(u)));
for (const u of FILES.bigsoundbank) await get(u, join(OUT, 'bigsoundbank', `bsb-${basename(u)}`));
for (const u of FILES.archives) {
  const file = join(OUT, 'archives', basename(u));
  const fresh = await get(u, file);
  const dest = join(OUT, basename(u).replace(/\.(zip|7z)$/, ''));
  if (!fresh) { try { await stat(dest); continue; } catch { /* extract below */ } }
  await mkdir(dest, { recursive: true });
  execFileSync(TAR, ['-xf', file, '-C', dest]); // bsdtar refuses absolute and ../ paths by default
}
console.log(`done, ${(bytes / 1e6).toFixed(1)} MB downloaded`);
