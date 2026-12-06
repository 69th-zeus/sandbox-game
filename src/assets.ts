import * as THREE from 'three/webgpu';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

/** Built by scripts/build-assets.mjs into public/assets/. */
export const assetUrl = (path: string) => `/assets/${path}`;

const gltf = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder); // Mesh2Motion clips are meshopt-compressed
const cache = new Map<string, Promise<GLTF>>();

/** Load a GLB once; callers share the result, so clone before mutating the scene graph. */
export function loadGLTF(path: string) {
  let p = cache.get(path);
  if (!p) cache.set(path, (p = gltf.loadAsync(assetUrl(path))));
  return p;
}

const tex = new THREE.TextureLoader();
/** Repeat-wrapped, mipmapped texture; pass srgb for colour maps. */
export async function loadTexture(path: string, srgb = false) {
  const t = await tex.loadAsync(assetUrl(path));
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
