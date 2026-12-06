// Builds the runtime assets in public/assets/ from assets-src/.
// Inputs: `node scripts/fetch-assets.mjs` (Poly Haven + Mesh2Motion, CC0) and the two Sketchfab
// downloads unzipped into assets-src/ (The Forgotten Knight, Realistic fir trees pack; CC BY 4.0).
// The 34 later Sketchfab downloads (assets-src/<folder>/scene.gltf, CC BY 4.0 / CC0) become trees/, flora/, props/,
// landmarks/, weapons/, creatures/ and enemies/ GLBs further down; those are skipped when the output already exists.
// Usage: node scripts/build-assets.mjs [--force] [--only <output id, e.g. props/cart or cart>]
//   --only also skips the knight / fir / Poly Haven / copy steps.
import { NodeIO, Logger } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { weld, simplify, prune, dedup, textureCompress, mergeDocuments, unpartition, metalRough, transformMesh, compactPrimitive, getBounds, joinPrimitives, resample, compressTexture, listTextureSlots } from '@gltf-transform/functions';
import { MeshoptSimplifier, MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import sharp from 'sharp';
import { mkdir, copyFile, readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const SRC = 'assets-src', OUT = 'public/assets';
const argv = process.argv.slice(2);
const FORCE = argv.includes('--force'), ONLY = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null;
await Promise.all([MeshoptSimplifier.ready, MeshoptDecoder.ready, MeshoptEncoder.ready]);
const io = new NodeIO().setLogger(new Logger(Logger.Verbosity.WARN)).registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
for (const d of ['', 'props', 'ground', 'anims']) await mkdir(`${OUT}/${d}`, { recursive: true });

const webp = (size) => textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [size, size] });
const tris = (doc) => doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives())
  .reduce((s, p) => s + (p.getIndices()?.getCount() ?? p.getAttribute('POSITION').getCount()) / 3, 0);
async function write(doc, path) {
  await io.write(path, doc);
  console.log(`${((await stat(path)).size / 1e6).toFixed(1).padStart(5)} MB  ${String(Math.round(tris(doc))).padStart(7)} tris  ${path}`);
}

if (!ONLY) { // the original pipeline; --only targets just the Sketchfab outputs below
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
}

// =====================================================================================================================
// Sketchfab downloads -> runtime GLBs (manifest: ASSETS below; credits: CREDITS.md; per-file report: assets-src/build-report.json)
// static : root children "<part>", "<part>_LOD1", "<part>_LOD2" (same LOD count per file), metres, +Y up,
//          each part's LOD0 base at y = 0 and centred on x = z = 0 (an `anchor` group shares one offset instead)
// skinned: skeleton + every clip kept, NOT rescaled (the runtime measures the posed mesh)
// weapon : one node, metres, origin at the grip centre, tip/head +Y, cutting edge (axe bit) +Z; shield: front +Z
// =====================================================================================================================
const sceneOf = (doc) => doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
const primsOf = (doc) => doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives());
const primTris = (p) => (p.getIndices()?.getCount() ?? p.getAttribute('POSITION').getCount()) / 3;
const meshTris = (mesh) => mesh.listPrimitives().reduce((s, p) => s + primTris(p), 0);
const JUNK_MAT = /annotation|scale_bar|checker|man_ref/i; // viewer props: labels, scale bars, colour checkers, size dummies

// small vec3 kit for orienting weapons / splitting scans
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => mul(a, 1 / Math.hypot(...a));
const mean = (pts) => mul(pts.reduce((s, p) => [s[0] + p[0], s[1] + p[1], s[2] + p[2]], [0, 0, 0]), 1 / pts.length);
const extent = (vals) => vals.reduce(([lo, hi], v) => [Math.min(lo, v), Math.max(hi, v)], [Infinity, -Infinity]);
/** principal axes, largest variance first (power iteration + deflation) */
function pca(pts) {
  const c = mean(pts), C = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const p of pts) { const d = sub(p, c); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[i * 3 + j] += d[i] * d[j]; }
  const axis = () => {
    let v = [0.57, 0.61, 0.55];
    for (let k = 0; k < 100; k++) v = unit([0, 1, 2].map((i) => C[i * 3] * v[0] + C[i * 3 + 1] * v[1] + C[i * 3 + 2] * v[2]));
    const l = dot(v, [0, 1, 2].map((i) => C[i * 3] * v[0] + C[i * 3 + 1] * v[1] + C[i * 3 + 2] * v[2]));
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[i * 3 + j] -= l * v[i] * v[j];
    return v;
  };
  const a = axis(), b = axis();
  return [a, b, cross(a, b)];
}
/** column-major mat4 mapping source point p to s * R * (p - origin), R rows = right, up, fwd */
function basis(up, fwd, origin, s) {
  fwd = unit(sub(fwd, mul(up, dot(fwd, up))));
  const right = cross(up, fwd), t = [right, up, fwd].map((r) => -dot(r, origin) * s);
  return [right[0] * s, up[0] * s, fwd[0] * s, 0, right[1] * s, up[1] * s, fwd[1] * s, 0, right[2] * s, up[2] * s, fwd[2] * s, 0, ...t, 1];
}
function worldPoints(nodes) {
  const out = [];
  for (const n of nodes) {
    const w = n.getWorldMatrix();
    for (const p of n.getMesh().listPrimitives()) {
      const a = p.getAttribute('POSITION').getArray();
      for (let i = 0; i < a.length; i += 3) {
        const [x, y, z] = [a[i], a[i + 1], a[i + 2]];
        out.push([w[0] * x + w[4] * y + w[8] * z + w[12], w[1] * x + w[5] * y + w[9] * z + w[13], w[2] * x + w[6] * y + w[10] * z + w[14]]);
      }
    }
  }
  return out;
}

async function hasAlpha(tex) {
  if (!tex) return false;
  const { channels } = await sharp(tex.getImage()).stats();
  return channels.length === 4 && channels[3].min < 128;
}

/** spec-gloss -> metal-rough, unlit scans -> lit PBR, BLEND -> MASK only with a real alpha channel, junk + unused attributes out */
async function cleanup(doc, drop) {
  const root = doc.getRoot();
  const ext = (n) => root.listExtensionsUsed().find((e) => e.extensionName === n);
  if (ext('KHR_materials_pbrSpecularGlossiness')) await doc.transform(metalRough()); // metallic 0 + IOR/specular, both disposed below
  for (const n of root.listNodes()) {
    const mats = n.getMesh()?.listPrimitives().map((p) => p.getMaterial()) ?? [];
    const invisible = mats.length > 0 && mats.every((m) => m && (JUNK_MAT.test(m.getName()) || (m.getAlphaMode() === 'BLEND' && m.getBaseColorFactor()[3] < 0.05 && !m.getBaseColorTexture())));
    if (invisible || drop?.test(n.getName())) n.dispose();
  }
  await doc.transform(prune());
  for (const m of root.listMaterials()) {
    if (!m.getMetallicRoughnessTexture()) {
      m.setMetallicFactor(0);
      if (m.getExtension('KHR_materials_unlit')) m.setRoughnessFactor(0.9); // Sketchfab "shadeless" scan
    }
    if (m.getAlphaMode() === 'BLEND') m.setAlphaMode((await hasAlpha(m.getBaseColorTexture())) ? 'MASK' : 'OPAQUE');
    if (m.getAlphaMode() === 'MASK') m.setAlphaCutoff(0.5);
    m.setDoubleSided(m.getAlphaMode() === 'MASK'); // ponytail: alpha-tested == foliage card / cloth, true for every asset here
  }
  for (const n of ['KHR_materials_unlit', 'KHR_materials_specular', 'KHR_materials_ior']) ext(n)?.dispose();
  // COLOR_0 multiplies albedo in glTF; none of these packs authors it as tint (PlantCatalog / spider teeth: AO bakes)
  for (const p of primsOf(doc)) for (const s of p.listSemantics()) if (s.startsWith('COLOR_')) p.setAttribute(s, null);
  await doc.transform(prune()); // also drops TEXCOORD_n no texture reads and TANGENT without a normal map
}

/** one root node per part with every node transform baked into (cloned) geometry; everything else leaves the scene */
function bake(doc, parts) {
  const scene = sceneOf(doc);
  const out = parts.map(([name, nodes]) => {
    const mesh = doc.createMesh(name);
    for (const n of nodes) {
      const m = n.getMesh().clone();
      transformMesh(m, n.getWorldMatrix());
      for (const p of m.listPrimitives()) mesh.addPrimitive(p);
      m.dispose();
    }
    // scans arrive as interleaved chunks of one surface: one primitive per material, so weld() closes the chunk borders
    const groups = Map.groupBy(mesh.listPrimitives(), (p) => p.getMaterial());
    for (const ps of groups.values()) {
      if (ps.length < 2) continue;
      mesh.addPrimitive(joinPrimitives(ps));
      for (const p of ps) { mesh.removePrimitive(p); p.dispose(); }
    }
    return doc.createNode(name).setMesh(mesh);
  });
  for (const c of scene.listChildren()) c.dispose();
  for (const n of out) scene.addChild(n);
  return out;
}

/** keep the triangles keep(i0, i1, i2, positions) accepts */
function filterTris(prim, keep) {
  const idx = prim.getIndices().getArray(), pos = prim.getAttribute('POSITION').getArray(), out = [];
  for (let i = 0; i < idx.length; i += 3) if (keep(idx[i], idx[i + 1], idx[i + 2], pos, i / 3)) out.push(idx[i], idx[i + 1], idx[i + 2]);
  prim.setIndices(prim.getIndices().clone().setArray(new Uint32Array(out)));
  compactPrimitive(prim);
}

/** uniform scale + translation so each anchor group's LOD0 bbox sits base-centred on the origin; fit(key, size, sizes) -> scale */
function place(parts, fit, anchor = (name) => name) {
  const box = new Map(), key = (n) => anchor(n.getName().replace(/_LOD\d$/, ''));
  for (const n of parts) {
    if (/_LOD\d$/.test(n.getName())) continue;
    const k = key(n), b = getBounds(n), o = box.get(k);
    box.set(k, o ? { min: o.min.map((v, i) => Math.min(v, b.min[i])), max: o.max.map((v, i) => Math.max(v, b.max[i])) } : b);
  }
  const sizes = new Map([...box].map(([k, b]) => [k, b.max.map((v, i) => v - b.min[i])]));
  for (const n of parts) {
    const k = key(n), b = box.get(k), s = fit(k, sizes.get(k), sizes);
    transformMesh(n.getMesh(), [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, (-s * (b.min[0] + b.max[0])) / 2, -s * b.min[1], (-s * (b.min[2] + b.max[2])) / 2, 1]);
  }
}

/** meshopt simplify to `ratio` of the triangles; no error cap, the budget decides */
function decimate(prim, ratio) {
  if (ratio >= 1) return;
  const idx = prim.getIndices(), src = new Uint32Array(idx.getArray()), pos = prim.getAttribute('POSITION').getArray();
  const target = Math.floor((src.length * ratio) / 3) * 3;
  let [dst] = MeshoptSimplifier.simplify(src, pos, 3, target, 1);
  // UV seams on fragmented atlases (scans, branch kits) lock the mesh far above budget: let collapses cross them
  if (dst.length > 1.25 * target) [dst] = MeshoptSimplifier.simplify(src, pos, 3, target, 1, ['Permissive']);
  prim.setIndices(idx.clone().setArray(dst));
  compactPrimitive(prim);
}

/** "<part>_LOD<k>" twins simplified from the full-res part, then LOD0 itself; a level is a ratio (<= 1), tri target (> 1) or null (keep) */
function addLods(doc, parts, levels) {
  const scene = sceneOf(doc), out = [...parts];
  for (const node of parts) {
    const mesh = node.getMesh(), full = meshTris(mesh);
    const ratio = (l) => (l == null ? 1 : l <= 1 ? l : l / full);
    levels.slice(1).forEach((l, i) => {
      const lod = doc.createMesh(`${node.getName()}_LOD${i + 1}`);
      for (const p of mesh.listPrimitives()) {
        const q = p.clone();
        decimate(q, ratio(l));
        if (primTris(q) > 0) lod.addPrimitive(q);
      }
      const n = doc.createNode(lod.getName()).setMesh(lod);
      scene.addChild(n);
      out.push(n);
    });
    for (const p of mesh.listPrimitives()) decimate(p, ratio(levels[0]));
  }
  return out;
}

// --- per-asset geometry hooks (run on baked parts, source units) ---------------------------------------------------

const triangle = (pos, a, b, c) => {
  const P = [a, b, c].map((v) => [pos[3 * v], pos[3 * v + 1], pos[3 * v + 2]]), n = cross(sub(P[1], P[0]), sub(P[2], P[0]));
  return { P, c: mean(P), up: n[1] > 0.75 * Math.hypot(...n) };
};
/** ground height under (x, z): lowest up-facing triangle within `reach` cells (so stones / wall tops see the ground beside them) */
function groundField(prims, cell, reach) {
  const key = (x, z) => `${Math.floor(x / cell)},${Math.floor(z / cell)}`, low = new Map(), memo = new Map();
  for (const p of prims) {
    const idx = p.getIndices().getArray(), pos = p.getAttribute('POSITION').getArray();
    for (let i = 0; i < idx.length; i += 3) {
      const t = triangle(pos, idx[i], idx[i + 1], idx[i + 2]), k = key(t.c[0], t.c[2]);
      if (t.up && !(low.get(k) <= t.c[1])) low.set(k, t.c[1]);
    }
  }
  return (x, z) => {
    const k = key(x, z);
    if (!memo.has(k)) {
      let g = Infinity;
      for (let i = -reach; i <= reach; i++) for (let j = -reach; j <= reach; j++) g = Math.min(g, low.get(key(x + i * cell, z + j * cell)) ?? Infinity);
      memo.set(k, g);
    }
    return memo.get(k);
  };
}

/** scans on a ground patch: keep what stands up from the ground (stones, wood) plus a thin ring of ground around it */
function trimGround(doc, parts) {
  for (const node of parts) {
    const prims = node.getMesh().listPrimitives(), b = getBounds(node), ext = Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]);
    const ground = groundField(prims, ext / 80, 5), tall = worldPoints([node]).filter((p) => p[1] > ground(p[0], p[2]) + ext / 100);
    const c = mean(tall), d = tall.map((p) => Math.hypot(p[0] - c[0], p[2] - c[2])).sort((x, y) => x - y), r = 1.08 * d[Math.floor(d.length * 0.98)];
    for (const p of prims) filterTris(p, (i, j, k, pos) => Math.hypot((pos[3 * i] + pos[3 * j] + pos[3 * k]) / 3 - c[0], (pos[3 * i + 2] + pos[3 * j + 2] + pos[3 * k + 2]) / 3 - c[2]) < r);
  }
}

/** ruin scans on a cut-box plinth + paving: drop triangles at or below the local ground */
function dropGround(doc, parts, cell = 1, reach = 2, keepAbove = 0.5) {
  const prims = parts.flatMap((n) => n.getMesh().listPrimitives()), ground = groundField(prims, cell, reach);
  for (const p of prims) {
    filterTris(p, (a, b, c, pos) => {
      const t = triangle(pos, a, b, c), g = ground(t.c[0], t.c[2]);
      return !(Math.max(...t.P.map((v) => v[1])) < g + keepAbove || t.c[1] < g - 0.2);
    });
  }
}

/** one scanned mesh -> its n biggest loose pieces (crumbs join the nearest piece), each laid with its long axis level */
const splitPieces = (n, name) => (doc, [part]) => {
  const prim = part.getMesh().listPrimitives()[0], idx = prim.getIndices().getArray(), pos = prim.getAttribute('POSITION').getArray();
  const nv = pos.length / 3, par = Int32Array.from({ length: nv }, (_, i) => i), byPos = new Map();
  const find = (v) => { while (par[v] !== v) v = par[v] = par[par[v]]; return v; };
  const join = (a, b) => { par[find(a)] = find(b); };
  for (let v = 0; v < nv; v++) { // UV seams split vertices, not pieces: join by position too
    const k = `${pos[3 * v]},${pos[3 * v + 1]},${pos[3 * v + 2]}`, u = byPos.get(k);
    if (u === undefined) byPos.set(k, v); else join(v, u);
  }
  for (let i = 0; i < idx.length; i += 3) { join(idx[i], idx[i + 1]); join(idx[i], idx[i + 2]); }
  const groups = new Map();
  for (let t = 0; t < idx.length / 3; t++) { const r = find(idx[3 * t]); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(t); }
  const sorted = [...groups.values()].sort((a, b) => b.length - a.length), big = sorted.slice(0, n);
  const centre = (ts) => mean(ts.map((t) => [pos[3 * idx[3 * t]], pos[3 * idx[3 * t] + 1], pos[3 * idx[3 * t] + 2]]));
  const centres = big.map(centre), label = new Int32Array(idx.length / 3);
  big.forEach((ts, i) => ts.forEach((t) => (label[t] = i)));
  for (const ts of sorted.slice(n)) {
    const c = centre(ts), i = centres.reduce((best, b, j) => (Math.hypot(...sub(b, c)) < Math.hypot(...sub(centres[best], c)) ? j : best), 0);
    ts.forEach((t) => (label[t] = i));
  }
  const scene = sceneOf(doc);
  const pieces = big.map((_, i) => {
    const q = prim.clone();
    filterTris(q, (a, b, c, p, t) => label[t] === i);
    const node = doc.createNode(`${name}_${i}`).setMesh(doc.createMesh(`${name}_${i}`).addPrimitive(q));
    // lay it down: rotate the long axis into the horizontal plane (Rodrigues about long x level)
    const [l] = pca(worldPoints([node])), h = unit([l[0], 0, l[2]]), k = cross(l, h), s = Math.hypot(...k);
    if (s > 1e-3) {
      const [x, y, z] = mul(k, 1 / s), cs = dot(l, h), C = 1 - cs;
      transformMesh(node.getMesh(), [cs + x * x * C, y * x * C + z * s, z * x * C - y * s, 0, x * y * C - z * s, cs + y * y * C, z * y * C + x * s, 0, x * z * C + y * s, y * z * C - x * s, cs + z * z * C, 0, 0, 0, 0, 1]);
    }
    scene.addChild(node);
    return node;
  });
  part.dispose();
  return pieces;
};

/** the bush pack lays LOD1 and the billboard out 3 m / 9 m behind LOD0 along -z: snap them back onto LOD0 */
function stackAuthoredLods(doc, parts) {
  const lod0 = new Map(parts.filter((n) => !/_LOD\d$/.test(n.getName())).map((n) => [n.getName(), getBounds(n)]));
  for (const n of parts.filter((n) => /_LOD\d$/.test(n.getName()))) {
    const a = lod0.get(n.getName().replace(/_LOD\d$/, '')), b = getBounds(n);
    const dz = Math.round((a.min[2] + a.max[2] - b.min[2] - b.max[2]) / 2 / 3) * 3;
    transformMesh(n.getMesh(), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, dz, 1]);
  }
}

// --- weapon frames: { up, fwd, origin, scale } in source space ------------------------------------------------------
function swordFrame(nodes) {
  const pts = worldPoints(nodes), c = mean(pts), [long, wide] = pca(pts);
  const t = pts.map((p) => dot(sub(p, c), long)), [t0, t1] = extent(t);
  let tg = 0, wmax = 0; // crossguard: the point farthest out along the blade-width axis
  pts.forEach((p, i) => { const w = Math.abs(dot(sub(p, c), wide)); if (w > wmax) { wmax = w; tg = t[i]; } });
  const hilt = tg - t0 < t1 - tg ? t0 : t1; // the crossguard sits near the hilt end
  // grip = the narrow stretch between crossguard and pommel (slices no wider than 1.3x the thinnest)
  const N = 24, width = new Array(N).fill(0), slice = (ti) => Math.min(N - 1, Math.floor(((ti - tg) / (hilt - tg)) * N));
  pts.forEach((p, i) => {
    const k = slice(t[i]); if (k < 0) return;
    const d = sub(p, c), r = Math.hypot(...sub(d, mul(long, dot(d, long))));
    width[k] = Math.max(width[k], r);
  });
  const thin = Math.min(...width.slice(2, N - 2)), grip = new Set(width.map((w, k) => (k >= 1 && w <= 1.3 * thin ? k : -1)).filter((k) => k >= 0));
  return { up: hilt === t0 ? long : mul(long, -1), fwd: wide, origin: mean(pts.filter((p, i) => grip.has(slice(t[i])))), scale: 0.92 / (t1 - t0) };
}
function axeFrame(nodes) {
  const haft = worldPoints(nodes.filter((n) => /handler/.test(n.getName()))), head = worldPoints(nodes.filter((n) => /head/.test(n.getName())));
  const c = mean(haft), hc = sub(mean(head), c);
  let [long] = pca(haft);
  if (dot(hc, long) < 0) long = mul(long, -1); // +Y toward the head
  const [t0, t1] = extent(worldPoints(nodes).map((p) => dot(sub(p, c), long))), scale = 0.75 / (t1 - t0);
  const tg = t0 + 0.1 / scale; // hand centre 10 cm above the butt
  const ring = haft.filter((p) => Math.abs(dot(sub(p, c), long) - tg) < 0.03 / scale);
  // the head's mass sits on the bit side of the haft (eye/poll near the axis): bit = head centroid offset off the axis
  return { up: long, fwd: sub(hc, mul(long, dot(hc, long))), origin: mean(ring), scale };
}
function shieldFrame(nodes) {
  const pts = worldPoints(nodes), c = mean(pts);
  let [long, wide, thin] = pca(pts);
  const along = (p) => dot(sub(p, c), long), side = (p) => Math.abs(dot(sub(p, c), wide));
  let [l0, l1] = extent(pts.map(along));
  const W = extent(pts.map(side))[1], across = (sel) => extent(pts.filter(sel).map(side))[1];
  // heater shield: flat wide top, pointed bottom
  if (across((p) => along(p) < l0 * 0.8) > across((p) => along(p) > l1 * 0.8)) { long = mul(long, -1); [l0, l1] = [-l1, -l0]; }
  // front bulges: the middle column sits ahead of the left/right rim
  if (dot(sub(mean(pts.filter((p) => side(p) < 0.1 * W)), mean(pts.filter((p) => side(p) > 0.85 * W))), thin) < 0) thin = mul(thin, -1);
  // no handle is modelled: origin on the back face, centre column, 55% up (where the enarmes would sit)
  const mid = (l0 + l1) / 2, hl = (l1 - l0) / 2;
  const band = pts.filter((p) => Math.abs(along(p) - mid - 0.1 * hl) < 0.15 * hl).sort((p, q) => side(p) - side(q)).slice(0, 12); // low-poly face: few inner vertices
  const back = extent(band.map((p) => dot(sub(p, c), thin)))[0];
  const origin = [0, 1, 2].map((i) => c[i] + long[i] * (mid + 0.1 * hl) + thin[i] * back);
  return { up: long, fwd: thin, origin, scale: 0.9 / (l1 - l0) };
}

// --- manifest ---------------------------------------------------------------------------------------------------------
const height = (m) => (k, s) => m / s[1];
const length = (m) => (k, s) => m / Math.max(s[0], s[2]);
const asIs = () => 1;
const ASSETS = [
  // trees / flora
  { id: 'trees/dead_firs', src: '64_dead_fir_trees_pack_low-poly', tex: 2048, // bark atlas is 512x2048: 2048 keeps it native
    // picked by eye from preview renders of the 64: tallest, most varied (broken top, split leader, wide / narrow crowns)
    parts: (ns) => [5, 3, 11, 16, 58, 39, 34].map((o, i) => [`dead_fir_${i}`, ns.filter((n) => n.getName() === `Object_${o}`)]),
    fit: asIs, lod: [2600, 1500, 650], notes: ['source already metres (10.5-12.2 m tall)', 'LOD1 keeps the major branches, LOD2 is trunk + stubs (thin branches go first)'] },
  { id: 'flora/bushes', src: 'bush_models_pack_gameready_lods', tex: 1024, drop: /^(Ground|Man ref)$/,
    parts: (ns) => [...new Set(ns.map((n) => /^Bush_\w+?_\d{3}/.exec(n.getName())?.[0]).filter(Boolean))].flatMap((id, i) =>
      [['', 'LOD0'], ['_LOD1', 'LOD1'], ['_LOD2', 'Billboard']].map(([suffix, lod]) => [`bush_${i}${suffix}`, ns.filter((n) => n.getName().startsWith(`${id}_${lod}`))])),
    pre: stackAuthoredLods, fit: asIs,
    notes: ['authored LODs: LOD0 -> bush_n, LOD1 -> bush_n_LOD1, billboard cross-cards -> bush_n_LOD2 (authored LOD2 dropped); order big_001-005, medium_001-005, small_001-005', 'checker ground + man reference removed'] },
  { id: 'flora/grass_tufts', src: 'real_bush', tex: 1024, parts: (ns) => ns.map((n, i) => [`tuft_${i}`, [n]]),
    fit: (k, s) => Math.min(0.6, Math.max(0.4, s[1] * 0.0042)) / s[1], notes: ['source cm; each tuft scaled to 0.4-0.6 m keeping their relative order', 'single LOD (15-107 tris each)'] },
  { id: 'flora/gentian', src: 'cc0__gentian_gentiana_zollingeri', tex: 1024, drop: /^Cube/, part: 'gentian_0', fit: height(0.35), lod: [2500, 800],
    notes: ['one plant (single stem, two flower heads): not separable, so one part', 'colour-checker cube removed; 7 source meshes are interleaved chunks of one scan', 'life size ~7 cm scaled to 0.35 m'] },
  { id: 'flora/lungwort', src: 'spring_lungwort_flowering_plants', tex: 1024, part: 'lungwort', fit: height(0.35), lod: [4000, 1200],
    pre: async (doc) => { // pink blooms -> blue-violet: rotate only pink/red texels (the calyx and stem stay green)
      const t = doc.getRoot().listMaterials().find((m) => /Pink/.test(m.getName())).getBaseColorTexture();
      const { data, info } = await sharp(t.getImage()).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = data.subarray(i, i + 3), v = Math.max(r, g, b), d = v - Math.min(r, g, b);
        if (d < 40) continue;
        const h = (v === r ? (g - b) / d + 6 : v === g ? (b - r) / d + 2 : (r - g) / d + 4) % 6; // hue in sextants
        if (h > 0.25 && h < 4.7) continue; // keep everything but magenta..red (282-15 deg)
        const hh = (h + 6 - 70 / 60) % 6, f = hh % 1, sec = Math.floor(hh), lo = v - d; // rotate -70 deg, same value + chroma
        const rgb = [[v, lo + d * f, lo], [v - d * f, v, lo], [lo, v, lo + d * f], [lo, v - d * f, v], [lo + d * f, lo, v], [v, lo, v - d * f]][sec];
        data.set(rgb.map(Math.round), i);
      }
      t.setImage(await sharp(data, { raw: info }).png().toBuffer()).setMimeType('image/png');
    }, notes: ['pink blooms rotated -70 deg to blue-violet (pink/red texels only)'] },
  { id: 'flora/male_fern', src: 'realistic_hd_male_fern_350', tex: 1024, drop: /scale/, part: 'male_fern', fit: height(0.9), lod: [8000, 2000, 600],
    notes: ['"Dryopteris scale" meshes removed (96k tris of mm-size chaff on the stalk base)', 'no COLOR_0 in source'] },
  { id: 'flora/fly_agaric', src: 'fly_agaric_mushroom', tex: 512, part: 'fly_agaric', fit: height(0.18), lod: [1500, 450], notes: ['pack holds one mushroom'] },
  // props
  { id: 'props/combat_dummy', src: 'medieval_combat_dummy', tex: 1024, part: 'dummy', fit: height(1.8), lod: [null, 0.3] },
  { id: 'props/barrel_crate', src: 'barrel__crate', tex: 1024,
    parts: (ns) => {
      const k = { barrel: 0, crate: 0 };
      return ns.map((n) => { const p = n.getParentNode().getName(), o = /barrel/.test(p) ? 'barrel' : 'crate'; return [/piece/.test(p) ? `${o}_broken_${k[o]++}` : o, [n]]; });
    },
    anchor: (name) => name.replace(/_\d+$/, ''), fit: (k, s, all) => (k.startsWith('barrel') ? 0.9 / all.get('barrel')[1] : 0.6 / all.get('crate')[1]),
    notes: ['broken pieces share ONE offset per object (the bbox base-centre of all its pieces, which the source models as an assembled broken object beside the intact one), so placing every *_broken_n at the same transform reassembles it; the broken barrel has no bottom stave, its lowest piece sits at y = 0', 'broken pieces use the intact object scale', 'single LOD (12-292 tris per part)'] },
  { id: 'props/old_barrel', src: 'old_barrel_free_download', tex: 1024, part: 'old_barrel', fit: height(0.95), lod: [null, 0.3] },
  { id: 'props/log_pile', src: 'log_pile_game_ready__2k_pbr', tex: 1024, part: 'log_pile', fit: asIs, lod: [null, 0.3] },
  { id: 'props/cart', src: 'medieval_cart', tex: 1024, small: /canvas|rope|cratewood|sack/, part: 'cart', fit: height(1.4), lod: [null, 0.3],
    notes: ['9 materials kept (separate texture sets, merging is not trivial); cart body maps 1024, cargo (sacks, rope, canvas, crate) 512'] },
  { id: 'props/torch', src: 'medieval_torch', tex: 512, part: 'torch', fit: asIs, lod: [null, 0.3], notes: ['wall bracket kept; flame not modelled'] },
  { id: 'props/chopping_block', src: 'wood_chopping_trunk_base', tex: 1024, part: 'chopping_block', fit: height(0.7), lod: [5000, 1500] },
  { id: 'props/firewood', src: 'dry_firewood', tex: 1024, pre: splitPieces(5, 'firewood'),
    fit: (k, s, all) => 0.7 / Math.max(...[...all.values()].flat()), lod: [null, 0.3], notes: ['one scanned mesh split into its 5 loose pieces, each rotated so its long axis is level, recentred; longest = 0.7 m'] },
  { id: 'props/mossy_log', src: 'mossy_old_tree_log', tex: 1024, part: 'mossy_log', fit: length(2.8), lod: [8000, 2500, 800] },
  { id: 'props/campfire', src: 'forest_stones_campfire', tex: 1024, part: 'campfire', pre: trimGround, fit: length(1.4), lod: [20000, 5000, 1500],
    notes: ['square ground patch trimmed to a circle 8% wider than what stands above the local ground (stones)'] },
  { id: 'props/stone_campfire', src: 'stone_campfire_3d_scan', tex: 1024, part: 'stone_campfire', pre: trimGround, fit: () => 1.3 / 8, lod: [15000, 4000, 1200],
    notes: ['38-unit ground disc trimmed to a circle 8% wider than what stands above the local ground (stone ring + the woodpile touching it)', 'scale from the stone ring (~8 source units across -> 1.3 m)'] },
  // landmarks
  { id: 'landmarks/chapel', src: 'st_alphage_church_ruin_2024', tex: 2048, part: 'chapel', drop: /^Object_(2|3|16|17)$/, pre: (doc, parts) => dropGround(doc, parts),
    fit: height(18), lod: [80000, 20000, 5000],
    notes: ['the low-poly box / glass meshes (Object_2, 3, 16, 17) dropped; the black plinth sides and modern paving are baked into the scan chunks, so triangles at or below the local ground (lowest up-facing surface within ~1.2 m) were removed instead',
      'left over: a ~2.4 m modern retaining-wall strip along x = +9.8 m (street level of the scan) and a thin kerb at x = -12.7 m; sink the chapel or hide them with terrain / foliage',
      'tallest point 18 m (tower), footprint 26 x 17.7 m'] },
  { id: 'landmarks/law_ruin', src: 'ruins_on_the_law_scotland', tex: 2048, part: 'law_ruin', fit: asIs, lod: [60000, 15000, 4000],
    notes: ['source already metres; includes its sloped grassy hilltop patch (13.5 m, a few m of relief): embed it in a slope or sink it'] },
  { id: 'landmarks/cross', src: 'camus_cross_-_monikie_angus_scotland', tex: 1024, part: 'cross', fit: height(2.2), lod: [30000, 8000, 2000],
    notes: ['3 scan chunks joined; a thin grass fringe at the foot is part of the scan (base y = 0 is its lowest point)'] },
  { id: 'landmarks/tomb', src: 'bjorns_tomb_from_botkyrka_church', tex: 1024, part: 'tomb', fit: length(1.9), lod: [12000, 4000, 1200] },
  { id: 'landmarks/transi', src: 'mossy_statue_transi_de_rene_de_chalon_game_ready', tex: 1024, part: 'transi', fit: height(2.2), lod: [15000, 5000, 1500] },
  { id: 'enemies/wendigo', src: 'wendigo', tex: 1024, part: 'wendigo', fit: height(2.6), lod: [null, 4000], notes: ['not rigged: static T-pose prop'] },
  // weapons (single LOD)
  { id: 'weapons/sword', kind: 'weapon', src: 'moonbrand_early_14th_c_arming_sword', tex: 1024, part: 'sword', frame: swordFrame, lod: [4000],
    notes: ['annotation planes, scale bar and their clip removed', 'blade +Y, blade-width axis +Z (double-edged: either edge), origin mid-grip between crossguard and pommel'] },
  { id: 'weapons/axe', kind: 'weapon', src: 'viking_axe', tex: 1024, part: 'axe', frame: axeFrame, lod: [4000],
    notes: ['haft axis by PCA of the handle mesh, head +Y, bit +Z (head centroid side), origin on the haft 10 cm above the butt'] },
  { id: 'weapons/shield', kind: 'weapon', src: 'medieval_shield', tex: 1024, part: 'shield', frame: shieldFrame, lod: [4000],
    notes: ['no handle modelled: origin on the back face, centre column, 55% up; front (painted cross) +Z, top +Y'] },
  // skinned
  { id: 'creatures/crow', kind: 'skinned', src: 'crow', tex: 512 },
  { id: 'creatures/bear', kind: 'skinned', src: 'realistic_animated_bear_3d_model', tex: 1024 },
  { id: 'creatures/doe', kind: 'skinned', src: 'realistic_animated_doe_3d_model', tex: 1024 },
  { id: 'creatures/elk', kind: 'skinned', src: 'realistic_animated_elk_3d_model', tex: 1024 },
  { id: 'enemies/undead', kind: 'skinned', src: 'cursed_undead_soldier_rig', tex: 1024, notes: ['invisible helper planes (alpha 0 material) removed'] },
  { id: 'enemies/spider', kind: 'skinned', src: 'spiderthing_take_3', tex: 1024, small: /Tooth/, lod: 0.37, notes: ['decimated 68k -> ~25k tris (skin weights carried)', 'tooth maps 512'] },
  { id: 'enemies/troll', kind: 'skinned', src: 'troll', tex: 1024 },
];

async function buildAsset(a) {
  const doc = await io.read(`${SRC}/${a.src}/scene.gltf`), kind = a.kind ?? 'static';
  if (kind !== 'skinned') for (const x of [...doc.getRoot().listAnimations(), ...doc.getRoot().listSkins()]) x.dispose();
  await cleanup(doc, a.drop);
  if (kind === 'skinned') {
    await doc.transform(resample()); // the WildMesh animals bake every joint on every frame of 80 clips
    if (a.lod) { await doc.transform(weld()); for (const p of primsOf(doc)) decimate(p, a.lod); }
  } else {
    const meshNodes = [];
    sceneOf(doc).traverse((n) => { if (n.getMesh()) meshNodes.push(n); });
    const frame = a.frame?.(meshNodes);
    let parts = bake(doc, a.parts ? a.parts(meshNodes) : [[a.part, meshNodes]]);
    await doc.transform(weld());
    parts = (await a.pre?.(doc, parts)) ?? parts;
    if (frame) transformMesh(parts[0].getMesh(), basis(frame.up, frame.fwd, frame.origin, frame.scale));
    parts = addLods(doc, parts, a.lod ?? [null]);
    if (!frame) place(parts, a.fit, a.anchor); // after decimation, so LOD0's own lowest vertex is the y = 0 base
  }
  await doc.transform(unpartition(), prune(), dedup());
  // VRAM: a 1024 map is ~5.6 MB of RGBA8 + mips once uploaded. Roughness / metal / AO maps (low frequency, flattened by
  // the Kuwahara pass anyway) and the asset's `small` set (matched on URI) get 512; colour, normal, emissive get a.tex.
  for (const t of doc.getRoot().listTextures()) {
    const minor = a.small?.test(t.getURI()) || listTextureSlots(t).every((slot) => /metallicRoughness|occlusion/.test(slot));
    const size = minor ? Math.min(512, a.tex) : a.tex;
    await compressTexture(t, { encoder: sharp, targetFormat: 'webp', resize: [size, size] });
  }
  return doc;
}

/** re-read an output, assert the contract, return its build-report entry */
async function report(a, path) {
  const doc = await io.read(path), root = doc.getRoot(), kind = a.kind ?? 'static';
  const fail = (msg) => { throw new Error(`${path}: ${msg}`); };
  const used = root.listExtensionsUsed().map((e) => e.extensionName);
  for (const e of ['KHR_materials_unlit', 'KHR_materials_pbrSpecularGlossiness', 'KHR_materials_specular', 'KHR_materials_ior']) if (used.includes(e)) fail(e);
  const textures = await Promise.all(root.listTextures().map(async (t) => { const m = await sharp(t.getImage()).metadata(); return [m.width, m.height]; }));
  if (textures.some((wh) => Math.max(...wh) > a.tex)) fail(`texture over ${a.tex}`);
  const entry = { path, kind, materials: root.listMaterials().length, textures: textures.map((wh) => wh.join('x')), bytes: (await stat(path)).size,
    gpuTextureMB: +(textures.reduce((s, [w, h]) => s + (w * h * 16) / 3, 0) / 1e6).toFixed(1) }; // RGBA8 + mip chain once uploaded
  if (kind === 'skinned') {
    const skins = root.listSkins();
    if (!skins.length || skins.some((s) => !s.getInverseBindMatrices() || !s.listJoints().length)) fail('skin lost');
    entry.joints = skins.map((s) => s.listJoints().length);
    entry.tris = Math.round(primsOf(doc).reduce((s, p) => s + primTris(p), 0));
    entry.clips = root.listAnimations().map((an) => ({ name: an.getName(), seconds: +Math.max(...an.listSamplers().map((s) => s.getInput().getMax([])[0])).toFixed(3) }));
  } else {
    const parts = {};
    for (const n of sceneOf(doc).listChildren()) {
      const [, base, k] = /^(.*?)(?:_LOD(\d))?$/.exec(n.getName());
      let t = 0;
      n.traverse((c) => { if (c.getMesh()) t += meshTris(c.getMesh()); });
      const part = (parts[base] ??= { lods: [] });
      part.lods[Number(k ?? 0)] = Math.round(t);
      if (k) continue;
      const b = getBounds(n);
      part.size = b.max.map((v, i) => +(v - b.min[i]).toFixed(3));
      if (!a.anchor && kind === 'static' && (Math.abs(b.min[1]) > 0.01 || Math.abs(b.min[0] + b.max[0]) > 0.02 || Math.abs(b.min[2] + b.max[2]) > 0.02)) fail(`${base} not base-centred`);
      if (kind === 'weapon' && ((a.part !== 'shield' && b.max[1] < -b.min[1]) || b.min.some((v) => v > 0) || b.max.some((v) => v < 0))) fail('grip origin outside the weapon or tip not +Y');
    }
    const counts = new Set(Object.values(parts).map((p) => p.lods.length));
    if (counts.size !== 1 || Object.values(parts).some((p) => p.lods.some((t) => !t))) fail(`uneven or empty LODs ${JSON.stringify(parts)}`);
    if (Object.values(parts).some((p) => Math.max(...p.size) > 60 || Math.max(...p.size) < 0.05)) fail('not metres?');
    entry.parts = parts;
  }
  entry.notes = a.notes ?? [];
  return entry;
}

const picked = (a) => ONLY === a.id || ONLY === a.id.split('/')[1];
if (ONLY && !ASSETS.some(picked)) throw new Error(`--only ${ONLY}: no such asset (ids: ${ASSETS.map((a) => a.id).join(', ')})`);
const entries = [], errors = [];
for (const a of ASSETS) {
  const path = `${OUT}/${a.id}.glb`;
  const pick = ONLY && picked(a);
  try {
    if (ONLY ? pick : FORCE || !existsSync(path)) {
      await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
      await write(await buildAsset(a), path);
    }
    if (existsSync(path)) entries.push(await report(a, path));
  } catch (e) {
    errors.push(e);
    console.error(e);
  }
}
await writeFile(`${SRC}/build-report.json`, JSON.stringify({
  contract: {
    static: 'root children "<part>" (LOD0), "<part>_LOD1", "<part>_LOD2"; same LOD count per file; metres, +Y up; each LOD0 base at y = 0, centred on x = z = 0, except parts sharing an anchor group (barrel_crate *_broken_n) which share their group offset',
    skinned: 'one skinned scene, every source clip kept by name, not rescaled (source units)',
    weapon: 'one node; metres; origin at the grip centre; tip / axe head +Y; edge / axe bit +Z; shield front +Z, top +Y',
    materials: 'metallic-roughness only; MASK (cutoff 0.5) + doubleSided only where the base colour has real alpha; webp textures',
  },
  totalBytes: entries.reduce((s, e) => s + e.bytes, 0), files: entries,
}, null, 1));
if (errors.length) throw new Error(`${errors.length} Sketchfab asset(s) failed, see above`);

console.log('done');
