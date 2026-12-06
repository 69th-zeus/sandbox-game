import * as THREE from 'three/webgpu';
import { color, fog, uniform, densityFogFactor, exponentialHeightFogFactor, mix, normalWorld, smoothstep } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Inspector } from 'three/addons/inspector/Inspector.js';
import { createPipeline, type Quality } from './painterly/pipeline';
import { createField } from './world/height';
import { buildWorld } from './world';
import { fogDrift, clouds, wind } from './world/wind';
import { buildKnight } from './knight';
import type { N } from './painterly/types';

const qs = new URLSearchParams(location.search);
const seed = Number(qs.get('seed') ?? 1);
const hud = document.getElementById('hud')!;

// --- renderer -------------------------------------------------------------
// powerPreference is honoured on macOS/Linux; Chrome on Windows ignores it (use chrome://flags/#force-high-performance-gpu)
const renderer = new THREE.WebGPURenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(Number(qs.get('dpr') ?? 1));
renderer.setSize(innerWidth, innerHeight);
// Neutral keeps saturation (AgX greyed the greens); the reel is punchy
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.75; // tuned to the reel: YAVG ~98-106 of its 90-130 range
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
const inspector = new Inspector();
renderer.inspector = inspector;
document.body.appendChild(renderer.domElement);
await renderer.init();

// Which GPU are we actually on? (R1: Chrome on Windows laptops defaults to the iGPU)
const backend = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'WebGPU' : 'WebGL2 fallback';
let gpu = 'unknown';
try {
  const info = (await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }))?.info; // same options as the renderer
  if (info) gpu = [info.vendor, info.architecture, info.description || info.device].filter(Boolean).join(' / ');
} catch { /* WebGPU unavailable */ }
const onIGPU = /intel/i.test(gpu);

// --- scene ------------------------------------------------------------------
const scene = new THREE.Scene();
const fogColor = uniform(color(0xaeb8b0)); // light overcast grey-green
const fogDensity = uniform(0.011);
const groundFogDensity = uniform(0.008);
const groundFogHeight = uniform(0); // set relative to the knight ground below
scene.fogNode = fog(fogColor, (densityFogFactor(fogDensity) as N).max((exponentialHeightFogFactor(groundFogDensity, groundFogHeight) as N).mul(fogDrift()).clamp(0, 1)));
// sky: fog colour fading to a slightly lighter, cooler top
scene.backgroundNode = (mix as N)(fogColor, color(0xd3dad6), smoothstep(0, 0.6, normalWorld.y.max(0)));

const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.1, 400);

// complementary lighting from the reel: warm key + cool blue rim
const sun = new THREE.DirectionalLight(0xfff1dc, 1.15); // overcast: soft key, the sky does most of the lighting
sun.position.set(30, 45, 20);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -45, right: 45, top: 45, bottom: -45, near: 1, far: 140 });
sun.shadow.bias = -0.0005;
scene.add(sun, sun.target);
const rim = new THREE.DirectionalLight(0x9ec3ff, 0.7);
rim.position.set(-30, 18, -35);
scene.add(rim);
scene.add(new THREE.HemisphereLight(0xe2e9e4, 0x5d7a35, 1.5));

const field = createField(seed);
const world = buildWorld(scene, field, 160);
const knight = buildKnight();
knight.position.set(0, field.heightAt(0, 0), 0);
groundFogHeight.value = knight.position.y + 1.6;
scene.add(knight);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, knight.position.y + 1.1, 0);
// pick the orbit angle (favouring the +x/+z flower side) where the ground leaves the camera most headroom
{
  let best = -Infinity;
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2, x = Math.sin(a) * 7, z = Math.cos(a) * 7;
    const room = knight.position.y + 2.6 - field.heightAt(x, z) + 0.6 * Math.cos(a - Math.PI / 4);
    if (room > best) { best = room; camera.position.set(x, Math.max(knight.position.y + 2.6, field.heightAt(x, z) + 1.6), z); }
  }
}
controls.enableDamping = true;
controls.maxDistance = 40;
controls.update();

// --- post -------------------------------------------------------------------
const { pipeline, params: P, rebuild } = createPipeline(renderer, scene, camera);
if (onIGPU && !qs.has('quality')) P.quality = 'generalized';
if (qs.has('quality')) P.quality = qs.get('quality') as Quality;
rebuild();

// --- GUI (r187 Inspector) ------------------------------------------------------
const gui = inspector.createParameters('Look-dev');
const test = { stressOrbit: false, orbitSpeed: 25 };
gui.add(P, 'quality', ['off', 'generalized', 'anisotropic']).name('Kuwahara').onChange(rebuild);
gui.add(P, 'scale', [0.5, 0.67, 0.75, 1]).name('Kuwahara scale').onChange(rebuild);
gui.add(test, 'stressOrbit').name('Stress orbit (flicker test)');
gui.add(test, 'orbitSpeed', 2, 60).name('Orbit speed');
const k = gui.addFolder('Kuwahara');
k.add(P.radius, 'value', 1, 12).name('radius');
k.add(P.crispRadius, 'value', 0, 8).name('crisp radius');
k.add(P.camSpeedFalloff, 'value', 0, 1).name('cam-speed falloff');
k.add(P.sharpness, 'value', 1, 18).name('sharpness q');
k.add(P.alpha, 'value', 0.5, 12).name('eccentricity');
k.add(P.sharpen, 'value', 0, 2).name('RCAS (0=max)');
const b = gui.addFolder('Bloom / lines / lens');
b.add(P.bloomStrength, 'value', 0, 3).name('bloom');
b.add(P.bloomRadius, 'value', 0, 1).name('bloom radius');
b.add(P.bloomAll, 'value', 0, 1).name('glow on everything');
b.add(P.outlineStrength, 'value', 0, 1).name('outline');
b.add(P.outlineThickness, 'value', 0.5, 3).name('line px');
b.add(P.outlineWobble, 'value', 0, 4).name('wobble px');
b.add(P.outlineFps, 'value', 1, 24).name('wobble fps');
b.add(P.ca, 'value', 0, 2).name('chromatic ab.');
const g = gui.addFolder('Grade / fog / paper');
g.add(P.saturation, 'value', 0, 2).name('saturation');
g.add(P.contrast, 'value', 0.7, 1.5).name('contrast');
g.add(P.flowerBoost, 'value', 1, 3).name('flower vividness');
g.add(fogDensity, 'value', 0, 0.05).name('fog');
g.add(groundFogDensity, 'value', 0, 0.3).name('ground fog');
g.add(clouds.strength, 'value', 0, 0.6).name('cloud shadows');
g.add(wind.strength, 'value', 0, 3).name('wind');
g.add(P.paperStrength, 'value', 0, 0.6).name('paper');
g.add(P.grain, 'value', 0, 0.3).name('grain');
g.add(P.vignette, 'value', 0, 1).name('vignette');

// --- loop -------------------------------------------------------------------
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

const clock = new THREE.Timer();
const prevFwd = new THREE.Vector3();
const fwd = new THREE.Vector3();
let fpsAcc = 0, fpsFrames = 0, fps = 0;
camera.getWorldDirection(prevFwd);

renderer.setAnimationLoop(() => {
  clock.update();
  const dt = Math.min(clock.getDelta(), 0.1);
  const t = clock.getElapsed();

  controls.autoRotate = test.stressOrbit;
  controls.autoRotateSpeed = test.orbitSpeed;
  controls.update(dt);
  // M1 has no camera collision yet: keep the orbit camera out of the hills (culled hill = sky shows through)
  const minY = field.heightAt(camera.position.x, camera.position.z) + 0.6;
  if (camera.position.y < minY) camera.position.y = minY;

  // camera angular speed (rad/s) drives the Kuwahara radius falloff (R2)
  camera.getWorldDirection(fwd);
  const ang = Math.acos(THREE.MathUtils.clamp(fwd.dot(prevFwd), -1, 1));
  P.camSpeed.value = THREE.MathUtils.lerp(P.camSpeed.value, dt > 0 ? ang / dt : 0, 0.25);
  prevFwd.copy(fwd);

  world.update(t, dt, camera);
  pipeline.render();

  fpsAcc += dt; fpsFrames++;
  if (fpsAcc > 0.5) {
    fps = fpsFrames / fpsAcc; fpsAcc = 0; fpsFrames = 0;
    hud.innerHTML =
      `${backend} | ${onIGPU ? `<span class="bad">${gpu} (iGPU: enable chrome://flags/#force-high-performance-gpu)</span>` : gpu}\n` +
      `${fps.toFixed(0)} fps | ${renderer.domElement.width}x${renderer.domElement.height} | kuwahara ${P.quality} @${P.scale} | seed ${seed}\n` +
      `gpu ${renderer.info.render.timestamp ? renderer.info.render.timestamp.toFixed(1) + ' ms' : 'n/a'} | draws ${renderer.info.render.drawCalls} | tris ${(renderer.info.render.triangles / 1e3).toFixed(0)}k | cam ${P.camSpeed.value.toFixed(2)} rad/s`;
  }
});

// dev handle for console tuning: dbg.P.ca.value = 0 etc.
Object.assign(window, { dbg: { P, rebuild, camera, controls, scene, renderer, fogDensity, groundFogDensity, groundFogHeight, fogColor, sun, rim } });
