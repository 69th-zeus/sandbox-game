// node scripts/check-world.mjs: M6 world self-check in node (chunk border seams, flat landmark/camp pads, determinism,
// felled-tree memory) plus chunk build timings. Bundles src/world/scatter.ts with rolldown (ships with vite).
import { rolldown } from 'rolldown';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';

const file = join(tmpdir(), `world-check-${process.pid}.mjs`);
const bundle = await rolldown({ input: 'src/world/scatter.ts', platform: 'node', logLevel: 'silent' });
await bundle.write({ file, format: 'esm' });
try {
  const { worldSelfCheck } = await import(pathToFileURL(file).href);
  const r = worldSelfCheck();
  console.log(`worldSelfCheck ok: ${r.chunks} chunks, ${(r.ms / r.chunks).toFixed(1)} ms/chunk, per chunk ~${Math.round(r.trees / r.chunks)} trees, ~${Math.round(r.grass / r.chunks)} grass, ~${Math.round(r.props / r.chunks)} props`);
} finally {
  rmSync(file, { force: true });
}
