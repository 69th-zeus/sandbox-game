import * as THREE from 'three/webgpu';
import { color, fog, uniform, densityFogFactor, exponentialHeightFogFactor, mix, normalWorld, smoothstep } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Inspector } from 'three/addons/inspector/Inspector.js';
import { createPipeline, type Quality } from './painterly/pipeline';
import { createField } from './world/height';
import { buildWorld } from './world';
import { fogDrift, clouds, wind } from './world/wind';
import { loadAvatar } from './game/avatar';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { assetUrl } from './assets';
import { groundAt } from './world/terrain';
import { createInput } from './game/input';
import { Controller } from './game/controller';
import { CameraRig } from './game/camera';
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
// iGPU tier: render the scene at 75% (the painterly post hides it); ?dpr overrides
if (onIGPU && !qs.has('dpr')) renderer.setPixelRatio(0.75);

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
sun.shadow.mapSize.setScalar(onIGPU ? 1024 : 2048);
// follows the knight (see loop), so a tight frustum is enough: sharper and fewer casters per shadow pass
const SHADOW_HALF = 32;
Object.assign(sun.shadow.camera, { left: -SHADOW_HALF, right: SHADOW_HALF, top: SHADOW_HALF, bottom: -SHADOW_HALF, near: 1, far: 140 });
const SUN_OFFSET = sun.position.clone();
sun.shadow.bias = -0.0005;
scene.add(sun, sun.target);
const rim = new THREE.DirectionalLight(0x9ec3ff, 0.7);
rim.position.set(-30, 18, -35);
scene.add(rim);
const hemi = new THREE.HemisphereLight(0xe2e9e4, 0x5d7a35, 1.4);
scene.add(hemi);
// overcast pine-forest HDRI, on the knight only (armour reflections): as scene.environment it cost every
// foliage/ground pixel two PMREM lookups for no visible gain under flat overcast light
const env = await new HDRLoader().loadAsync(assetUrl('misty_pines_1k.hdr'));
env.mapping = THREE.EquirectangularReflectionMapping;

const field = createField(seed);
const [world, avatar] = await Promise.all([buildWorld(scene, field, 160), loadAvatar()]);
const knight = avatar.object;
knight.traverse((o) => {
  const m = (o as THREE.Mesh).material as THREE.MeshStandardNodeMaterial | undefined;
  if ((o as THREE.Mesh).isMesh && m) { m.envMap = env; m.envMapIntensity = 0.8; }
});
knight.position.set(0, field.heightAt(0, 0), 0);
groundFogHeight.value = knight.position.y + 1.6;
scene.add(knight);

// --- player + cameras (M2). ?orbit = free look-dev orbit camera instead
const SIZE = 160;
const ground = (x: number, z: number) => groundAt(field, SIZE, x, z);
const controller = new Controller(ground, world.colliders, SIZE / 2 - 22);
controller.place(0, 0);
const rig = new CameraRig(camera, ground, controller.raycastTrunks.bind(controller));
rig.yaw = Math.PI / 4; // face the flower meadow
const input = createInput(renderer.domElement);
const orbitMode = qs.has('orbit');

const controls = new OrbitControls(camera, renderer.domElement);
controls.enabled = orbitMode;
controls.target.set(0, knight.position.y + 1.1, 0);
camera.position.set(-5, knight.position.y + 2.6, -5);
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

const STEP = 1 / 60; // fixed simulation rate: 120/144 Hz panels don't change gameplay
let acc = 0;
const prevPos = new THREE.Vector3().copy(controller.pos);
const wish = new THREE.Vector2();
const ev = { jumped: false, landed: false, rolled: false }; // controller one-step events, latched per frame for the avatar
const eye = new THREE.Vector3();
let twos = false;
const snap = (v: number, q: number) => Math.round(v / q) * q;

renderer.setAnimationLoop(() => {
  clock.update();
  const dt = Math.min(clock.getDelta(), 0.1);
  const t = clock.getElapsed();

  if (orbitMode) {
    controls.autoRotate = test.stressOrbit;
    controls.autoRotateSpeed = test.orbitSpeed;
    controls.update(dt);
    const minY = field.heightAt(camera.position.x, camera.position.z) + 0.6;
    if (camera.position.y < minY) camera.position.y = minY;
    avatar.update(dt, { speed: 0, state: 'ground', jumped: false, landed: false, rolled: false, attack: false }); // idle for look-dev
  } else {
    const { dx, dy } = input.takeLook();
    rig.look(dx, dy);
    if (input.take('toggleView')) rig.mode = rig.mode === 'third' ? 'first' : 'third';
    if (input.take('toggleTwos')) twos = !twos;
    avatar.twos = twos && rig.mode === 'third'; // first-person eye rides the head bone: keep it at 60 Hz
    acc += dt;
    while (acc >= STEP) {
      prevPos.copy(controller.pos);
      rig.moveDir(input.moveX, input.moveY, wish);
      controller.step(STEP, wish, input.sprint, input.take('jump'), input.take('roll'), rig.mode === 'first' ? rig.yaw : null);
      ev.jumped ||= controller.jumped; ev.landed ||= controller.landed; ev.rolled ||= controller.rolled;
      acc -= STEP;
    }
    knight.position.lerpVectors(prevPos, controller.pos, acc / STEP); // render-interpolated
    knight.rotation.y = controller.yaw;
    knight.visible = rig.mode === 'third';
    avatar.update(dt, { speed: controller.speed, state: controller.state, ...ev, attack: input.take('attack') });
    ev.jumped = ev.landed = ev.rolled = false;
    rig.update(dt, knight.position, rig.mode === 'first' ? avatar.head(eye) : null, input.sprint && controller.speed > 5);
  }

  // shadow frustum follows the knight, snapped to shadow texels so edges don't crawl
  const texel = (2 * SHADOW_HALF) / sun.shadow.mapSize.x;
  sun.target.position.set(snap(knight.position.x, texel), knight.position.y, snap(knight.position.z, texel));
  sun.position.copy(sun.target.position).add(SUN_OFFSET);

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
      (orbitMode ? '' : `${input.locked() ? 'WASD move | Shift sprint | Space jump | Ctrl/C roll | LMB attack | V 1st/3rd | T on-twos | Esc release mouse' : 'click the view to control the knight'}
`) +
      `gpu ${renderer.info.render.timestamp ? renderer.info.render.timestamp.toFixed(1) + ' ms' : 'n/a'} | draws ${renderer.info.render.drawCalls} | tris ${(renderer.info.render.triangles / 1e3).toFixed(0)}k | cam ${P.camSpeed.value.toFixed(2)} rad/s`;
  }
});

// dev handle for console tuning: dbg.P.ca.value = 0 etc.
Object.assign(window, { dbg: { P, rebuild, camera, controls, scene, renderer, fogDensity, groundFogDensity, groundFogHeight, fogColor, sun, rim, controller, rig, knight, avatar, hemi } });
