// Dev tool: one-line-per-asset inventory of every assets-src/<dir>/scene.gltf (tris, materials, textures, skins, clips).
// Usage: node scripts/inspect-assets.mjs [dir...]  -> also writes assets-src/inventory.json
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import sharp from 'sharp';

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const dirs = process.argv.slice(2).length ? process.argv.slice(2) : (await readdir('assets-src')).filter((d) => existsSync(`assets-src/${d}/scene.gltf`));
const out = {};
for (const d of dirs) {
  const doc = await io.read(`assets-src/${d}/scene.gltf`);
  const r = doc.getRoot();
  const prims = r.listMeshes().flatMap((m) => m.listPrimitives());
  const tris = prims.reduce((s, p) => s + (p.getIndices()?.getCount() ?? p.getAttribute('POSITION').getCount()) / 3, 0);
  const texs = await Promise.all(r.listTextures().map(async (t) => {
    const img = t.getImage();
    const m = img ? await sharp(img).metadata().catch(() => ({})) : {};
    return { name: t.getName() || t.getURI(), w: m.width, h: m.height, kb: Math.round((img?.byteLength ?? 0) / 1024) };
  }));
  const sem = new Set(prims.flatMap((p) => p.listSemantics()));
  const alpha = r.listMaterials().map((m) => m.getAlphaMode()).filter((a) => a !== 'OPAQUE');
  const bbox = (() => { // world-ish bounds of the default scene, in source units
    const s = r.getDefaultScene() ?? r.listScenes()[0];
    let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    s.traverse((n) => {
      const mesh = n.getMesh(); if (!mesh) return;
      const w = n.getWorldMatrix();
      for (const p of mesh.listPrimitives()) {
        const pos = p.getAttribute('POSITION'); const a = pos.getMin([]), b = pos.getMax([]);
        for (const c of [[a[0], a[1], a[2]], [b[0], b[1], b[2]], [a[0], b[1], a[2]], [b[0], a[1], b[2]]]) {
          const x = w[0] * c[0] + w[4] * c[1] + w[8] * c[2] + w[12], y = w[1] * c[0] + w[5] * c[1] + w[9] * c[2] + w[13], z = w[2] * c[0] + w[6] * c[1] + w[10] * c[2] + w[14];
          min = [Math.min(min[0], x), Math.min(min[1], y), Math.min(min[2], z)]; max = [Math.max(max[0], x), Math.max(max[1], y), Math.max(max[2], z)];
        }
      }
    });
    return max.map((v, i) => +(v - min[i]).toFixed(2));
  })();
  out[d] = {
    tris: Math.round(tris), meshes: r.listMeshes().length, prims: prims.length, nodes: r.listNodes().length,
    materials: r.listMaterials().map((m) => m.getName()), alpha,
    textures: texs, texMB: +(texs.reduce((s, t) => s + t.kb, 0) / 1024).toFixed(1),
    skins: r.listSkins().map((s) => s.listJoints().length), clips: r.listAnimations().map((a) => `${a.getName()}(${a.listChannels().length})`),
    ext: r.listExtensionsUsed().map((e) => e.extensionName), semantics: [...sem], size: bbox,
    sizeMB: +((await readdir(`assets-src/${d}`, { recursive: true })).length && 0),
  };
  const o = out[d];
  console.log(`${d}\n  ${o.tris} tris, ${o.meshes} meshes/${o.prims} prims, ${o.materials.length} mats${o.alpha.length ? ` (${o.alpha.join(',')})` : ''}, ${o.textures.length} tex ${o.texMB} MB max ${Math.max(0, ...o.textures.map((t) => t.w ?? 0))}px, size ${o.size.join('x')}` +
    `${o.skins.length ? `, skin joints ${o.skins.join('/')}` : ''}${o.clips.length ? `, ${o.clips.length} clips` : ''}${o.ext.length ? `, ext ${o.ext.join(' ')}` : ''}, attrs ${o.semantics.join(' ')}`);
}
await writeFile('assets-src/inventory.json', JSON.stringify(out, null, 1));
