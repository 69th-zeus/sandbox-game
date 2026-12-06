// Builds the runtime assets in public/assets/ from assets-src/.
// Inputs: `node scripts/fetch-assets.mjs` (Poly Haven + Mesh2Motion, CC0) and the two Sketchfab
// downloads unzipped into assets-src/ (The Forgotten Knight, Realistic fir trees pack; CC BY 4.0).
// Usage: node scripts/build-assets.mjs
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { weld, simplify, prune, dedup, textureCompress, mergeDocuments, unpartition } from '@gltf-transform/functions';
import { MeshoptSimplifier, MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import sharp from 'sharp';
import { mkdir, copyFile, readdir, stat } from 'node:fs/promises';

const SRC = 'assets-src', OUT = 'public/assets';
await Promise.all([MeshoptSimplifier.ready, MeshoptDecoder.ready, MeshoptEncoder.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
for (const d of ['', 'props', 'ground', 'anims']) await mkdir(`${OUT}/${d}`, { recursive: true });

const webp = (size) => textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [size, size] });
const tris = (doc) => doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives())
  .reduce((s, p) => s + (p.getIndices()?.getCount() ?? p.getAttribute('POSITION').getCount()) / 3, 0);
async function write(doc, path) {
  await io.write(path, doc);
  console.log(`${((await stat(path)).size / 1e6).toFixed(1).padStart(5)} MB  ${String(Math.round(tris(doc))).padStart(7)} tris  ${path}`);
}

// --- hero knight: drop the 125k-tri unskinned rose/ivy dressing, alpha-test the cloak, ~60k tris
{
  const doc = await io.read(`${SRC}/the_forgotten_knight/scene.gltf`);
  const root = doc.getRoot();
  for (const n of root.listNodes()) {
    const roses = n.getName().startsWith('roses') || n.getMesh()?.listPrimitives().some((p) => p.getMaterial()?.getName() === 'roses_mat');
    if (roses) { n.getMesh()?.dispose(); n.dispose(); }
  }
  for (const m of root.listMaterials()) if (m.getAlphaMode() === 'BLEND') m.setAlphaMode('MASK').setAlphaCutoff(0.5);
  // only TEXCOORD_0 is sampled once the roses are gone
  for (const p of root.listMeshes().flatMap((m) => m.listPrimitives())) {
    for (const s of p.listSemantics()) if (/^TEXCOORD_[1-9]$/.test(s)) p.setAttribute(s, null);
  }
  await doc.transform(
    weld(),
    simplify({ simplifier: MeshoptSimplifier, ratio: 0.6, error: 0.001 }),
    prune(), dedup(), webp(1024),
  );
  await write(doc, `${OUT}/knight.glb`);
}

// --- fir pack: 9 trees x LOD0-2 + LOD3 billboard; blended cards -> alpha test (sorts, shadows, Kuwahara depth)
{
  const doc = await io.read(`${SRC}/realistic_fir_trees_pack_lods_gameready/scene.gltf`);
  const root = doc.getRoot();
  for (const m of root.listMaterials()) if (m.getAlphaMode() === 'BLEND') m.setAlphaMode('MASK').setAlphaCutoff(0.5);
  root.listExtensionsUsed().find((e) => e.extensionName === 'KHR_materials_specular')?.dispose(); // specularF0 maps: not worth 9 textures
  await doc.transform(prune(), dedup(), webp(2048));
  await write(doc, `${OUT}/fir.glb`);
}

// --- Poly Haven props: LOD0 + simplified "<name>_LOD1" copies in one file, sharing the material
const PROPS = [
  // id, LOD0 ratio, LOD1 ratio, alpha card
  ['rock_moss_set_01', 0.3, 0.05, false],
  ['rock_moss_set_02', 0.4, 0.07, false],
  ['tree_stump_01', 0.12, 0.02, false],
  ['dead_tree_trunk', 0.05, 0.01, false],
  ['fern_02', 1, 0.35, true],
];
for (const [id, r0, r1, alpha] of PROPS) {
  const path = `${SRC}/polyhaven/${id}/${id}.gltf`;
  const doc = await io.read(path), lo = await io.read(path);
  if (r0 < 1) await doc.transform(weld(), simplify({ simplifier: MeshoptSimplifier, ratio: r0, error: 0.004 }));
  await lo.transform(weld(), simplify({ simplifier: MeshoptSimplifier, ratio: r1, error: 0.04 }));
  for (const n of lo.getRoot().listNodes()) n.setName(`${n.getName()}_LOD1`);
  const mat = doc.getRoot().listMaterials()[0]; // every Poly Haven model here has exactly one
  const scene = doc.getRoot().listScenes()[0];
  mergeDocuments(doc, lo);
  for (const extra of doc.getRoot().listScenes().slice(1)) {
    for (const n of extra.listChildren()) scene.addChild(n);
    extra.dispose();
  }
  for (const p of doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives())) p.setMaterial(mat);
  if (alpha) {
    // the shipped diffuse JPG has no alpha: pack the separate alpha PNG into it
    const tex = mat.getBaseColorTexture();
    const a = await sharp(`${SRC}/polyhaven/${id}/textures/${id}_alpha_1k.png`).extractChannel(0).raw().toBuffer({ resolveWithObject: true });
    const png = await sharp(tex.getImage()).removeAlpha()
      .joinChannel(a.data, { raw: { width: a.info.width, height: a.info.height, channels: 1 } }).png().toBuffer();
    tex.setImage(png).setMimeType('image/png').setURI(`${id}_diff_alpha.png`);
    mat.setAlphaMode('MASK').setAlphaCutoff(0.5).setDoubleSided(true);
  }
  await doc.transform(unpartition(), prune(), dedup(), webp(1024));
  await write(doc, `${OUT}/props/${id}.glb`);
}

// --- ground PBR sets, sky HDRI, Mesh2Motion clips: copied as-is (already small)
for (const id of ['forest_leaves_02', 'leafy_grass', 'dirt_floor']) {
  for (const k of ['diffuse', 'nor_gl', 'arm']) await copyFile(`${SRC}/polyhaven/${id}/${id}_${k}_1k.jpg`, `${OUT}/ground/${id}_${k}.jpg`);
}
await copyFile(`${SRC}/polyhaven/misty_pines_1k.hdr`, `${OUT}/misty_pines_1k.hdr`);
for (const f of await readdir(`${SRC}/mesh2motion`)) await copyFile(`${SRC}/mesh2motion/${f}`, `${OUT}/anims/${f}`);
console.log('done');
