import * as THREE from 'three/webgpu';
import { color, fog, uniform, densityFogFactor, exponentialHeightFogFactor, mix, normalWorld, smoothstep } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Inspector } from 'three/addons/inspector/Inspector.js';
import { createPipeline, type Quality } from './painterly/pipeline';
import { createField, type Field } from './world/height';
import { buildWorld, type World } from './world';
import { fogDrift, clouds, wind } from './world/wind';
import { loadAvatar } from './game/avatar';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { assetUrl } from './assets';
import { groundAt } from './world/terrain';
import { createInput } from './game/input';
import { Controller, tuning, type Collider } from './game/controller';
import { CameraRig } from './game/camera';
import { Combat, type Target } from './game/combat';
import { Physics, Character } from './physics/physics';
import { Felling } from './world/felling';
import { buildWildlife, type Wildlife } from './world/wildlife';
import type { TreeRef } from './world/trees';
import { SwordTrail } from './fx/trail';
import { Particles } from './fx/particles';
import { Shake } from './fx/shake';
import { ImpactFX } from './fx/impact';
import type { N } from './painterly/types';

const qs = new URLSearchParams(location.search);
let seed = Math.max(1, Math.floor(Number(qs.get('seed') ?? 1)) || 1);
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

// --- world + physics (M4). Rebuilt in place when the seed changes (side menu > World)
const SIZE = 160;
let field: Field = createField(seed);
const ground = (x: number, z: number) => groundAt(field, SIZE, x, z);
const [physics, firstWorld, avatar] = await Promise.all([Physics.create(), buildWorld(scene, field, SIZE), loadAvatar()]);
let world: World = firstWorld;
const knight = avatar.object;
const combat = new Combat();
const bodyOf = new Map<Collider, ReturnType<Physics['addStatic']>>();
const _v = new THREE.Vector3(), _d = new THREE.Vector3();
let felling!: Felling;

/** a standing fir as a blade target: chops and finishers take 1 hp, other swings 0.4; the last blow fells it */
const treeTarget = (t: TreeRef): Target => ({
  kind: 'tree', x: t.x, z: t.z, y0: t.y, y1: t.y + 2.6, r: t.r, fx: 'chips',
  alive: () => t.alive,
  hit(h) {
    t.hp -= h.strike.kind === 'chop' || h.strike.step === 2 ? 1 : 0.4;
    if (t.hp > 0) return;
    h.heavy = true; h.hitstop = 0.13; h.shake = 0.65;
    const away = new THREE.Vector3(t.x - knight.position.x, 0, t.z - knight.position.z).normalize();
    felling.fell(t, away.addScaledVector(h.dir, 0.5).normalize());
  },
});

/** a felled tree's or smashed prop's cylinder leaves the physics world */
function dropCollider(c: Collider) {
  const id = bodyOf.get(c);
  if (id) { physics.remove(id); bodyOf.delete(c); }
}

/** terrain heightfield, a static cylinder per trunk/rock collider, felling and blade targets for the current world */
function addWorldPhysics() {
  physics.heightfield(ground, SIZE, 'world');
  for (const c of world.colliders) {
    bodyOf.set(c, physics.addStatic(physics.cylinder(c.h ?? 6, c.r), _v.set(c.x, ground(c.x, c.z) - 0.6, c.z), undefined, 'world'));
  }
  felling = new Felling(world.root, physics, world.trees.firs, world.trees.lods, dropCollider, 'world');
  for (const t of world.trees.trees) combat.add(treeTarget(t));
  for (const t of world.blocks.wire(physics, dropCollider)) combat.add(t); // dummy, breakables, ruin/cart triangle colliders
  physics.optimize();
}
addWorldPhysics();
knight.traverse((o) => {
  const m = (o as THREE.Mesh).material as THREE.MeshStandardNodeMaterial | undefined;
  if ((o as THREE.Mesh).isMesh && m) { m.envMap = env; m.envMapIntensity = 0.8; }
});
knight.position.set(0, ground(0, 0), 0);
groundFogHeight.value = knight.position.y + 1.6;
scene.add(knight);
/** crows on the world's perches, deer herds in its clearings; rebuilt with the world */
const spawnWildlife = () => buildWildlife(scene, { seed, ground, perches: world.blocks.perches, herds: world.blocks.herds, free: world.blocks.free, player: knight.position });
let wildlife: Wildlife = await spawnWildlife();

// --- player + cameras (M2). ?orbit = free look-dev orbit camera instead
const character = new Character(physics, tuning.radius, tuning.height, knight.position);
const controller = new Controller(character, SIZE / 2 - 22);
controller.place(0, ground(0, 0) + 0.05, 0);
/** camera spring arm vs everything solid (trunks, rocks, felled logs, terrain) */
const armRay = (o: THREE.Vector3, d: THREE.Vector3, len: number, pad: number) => {
  const h = physics.ray(o, d, len + pad);
  return h ? Math.max(0.3, h.distance - pad) : len;
};
const rig = new CameraRig(camera, ground, armRay);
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

// --- combat juice (M3): trail / sparks / chips skip Kuwahara and ink via mask.b (pipeline.ts), shake, impact frames
const trail = new SwordTrail();
const particles = new Particles({ ground });
const shake = new Shake();
const impact = new ImpactFX(P, camera);
scene.add(trail.mesh, particles.object);

// --- GUI (r187 Inspector) ------------------------------------------------------
const gui = inspector.createParameters('Look-dev');
// root-level controls first: anything added after a folder renders as if it were inside it
const test = { stressOrbit: false, orbitSpeed: 25 };
gui.add(P, 'quality', ['off', 'generalized', 'anisotropic']).name('Kuwahara').onChange(rebuild);
gui.add(P, 'scale', [0.5, 0.67, 0.75, 1]).name('Kuwahara scale').onChange(rebuild);
gui.add(test, 'stressOrbit').name('Stress orbit (flicker test)');
gui.add(test, 'orbitSpeed', 2, 60).name('Orbit speed');
let busy = false;
const worldP = {
  seed,
  generate: () => void regenerate(Math.max(1, Math.floor(worldP.seed) || 1)),
  random: () => { worldP.seed = 1 + Math.floor(Math.random() * 99999); worldP.generate(); },
};
const wf = gui.addFolder('World');
wf.add(worldP, 'seed').name('seed').listen();
wf.add(worldP, 'generate').name('Generate world');
wf.add(worldP, 'random').name('Random seed');
const fxf = gui.addFolder('Combat FX');
fxf.add(shake, 'scale', 0, 1).name('camera shake');
fxf.add(impact, 'enabled').name('impact frames');

/** swap the world for another seed: same knight and physics instance, new terrain, forest and props */
async function regenerate(next: number) {
  if (busy) return;
  busy = true;
  try {
    combat.clear();
    wildlife.dispose();
    world.dispose();
    felling.dispose();
    physics.clear('world');
    bodyOf.clear();
    seed = worldP.seed = next;
    field = createField(seed);
    world = await buildWorld(scene, field, SIZE);
    addWorldPhysics();
    wildlife = await spawnWildlife();
    controller.place(0, ground(0, 0) + 0.05, 0);
    prevPos.copy(controller.pos);
    knight.position.copy(controller.pos);
    groundFogHeight.value = knight.position.y + 1.6;
    qs.set('seed', String(seed));
    history.replaceState(null, '', `?${qs}`);
  } finally { busy = false; }
}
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
const hilt = new THREE.Vector3(), tip = new THREE.Vector3();
let twos = false;
let hitStop = 0; // s left: simulation and animation freeze, camera and FX keep going
const yawTo = (t: Target) => Math.atan2(t.x - controller.pos.x, t.z - controller.pos.z);
const snap = (v: number, q: number) => Math.round(v / q) * q;

renderer.setAnimationLoop(() => {
  clock.update();
  const real = Math.min(clock.getDelta(), 0.1);
  const t = clock.getElapsed();
  const dt = hitStop > 0 || busy ? 0 : real; // busy: no terrain to stand on while a new world builds
  hitStop = Math.max(0, hitStop - real);

  if (orbitMode) {
    controls.autoRotate = test.stressOrbit;
    controls.autoRotateSpeed = test.orbitSpeed;
    controls.update(real);
    const minY = field.heightAt(camera.position.x, camera.position.z) + 0.6;
    if (camera.position.y < minY) camera.position.y = minY;
    avatar.update(dt, { speed: 0, state: 'ground', jumped: false, landed: false, rolled: false, attack: false, chop: false }); // idle for look-dev
  } else {
    const { dx, dy } = input.takeLook();
    rig.look(dx, dy);
    if (input.take('toggleView')) rig.mode = rig.mode === 'third' ? 'first' : 'third';
    if (input.take('toggleTwos')) twos = !twos;
    avatar.twos = twos && rig.mode === 'third'; // first-person eye rides the head bone: keep it at 60 Hz
    // aim: swings turn toward the closest target in front of the camera; a tree in reach turns the attack into a chop
    const aimT = combat.aim(controller.pos, rig.yaw, 3.2, 1.3);
    const chopT = combat.aim(controller.pos, controller.yaw, 1.6, 1.0, 'tree');
    const attack = input.take('attack');
    const s0 = avatar.strike();
    if (attack && chopT && s0?.kind !== 'chop') combat.chopTarget = chopT; // a click mid-chop is ignored by the avatar: keep its tree
    // a chop faces its own tree, not the camera aim
    const faceT = s0?.kind === 'chop' && combat.chopTarget?.alive() ? combat.chopTarget : aimT;
    acc += dt;
    while (acc >= STEP) {
      prevPos.copy(controller.pos);
      rig.moveDir(input.moveX, input.moveY, wish);
      const d = avatar.drive;
      // facing: first person = camera; attacking = the target, else the camera aim when planted, else motion
      const face = rig.mode === 'first' ? rig.yaw
        : d.face ? (faceT ? yawTo(faceT) : d.scale < 0.5 || wish.lengthSq() < 0.01 ? rig.yaw : null) : null;
      controller.step(STEP, wish, input.sprint, input.take('jump'), input.take('roll'), face, d);
      physics.step(STEP);
      ev.jumped ||= controller.jumped; ev.landed ||= controller.landed; ev.rolled ||= controller.rolled;
      acc -= STEP;
    }
    knight.position.lerpVectors(prevPos, controller.pos, acc / STEP); // render-interpolated
    knight.rotation.y = controller.yaw;
    knight.visible = rig.mode === 'third';
    avatar.update(dt, { speed: controller.speed, state: controller.state, ...ev, attack, chop: !!chopT });
    ev.jumped = ev.landed = ev.rolled = false;

    // --- combat: swept blade -> hits -> hit-stop, shake, impact frame, particles
    knight.updateMatrixWorld(true);
    avatar.blade(hilt, tip);
    const strike = avatar.strike();
    trail.push(hilt, tip, !!strike?.active && strike.kind === 'swing' && rig.mode === 'third', t);
    for (const h of combat.update(strike, hilt, tip, controller.pos)) {
      hitStop = Math.max(hitStop, h.hitstop);
      shake.add(h.shake);
      impact.hit(h.point, h.heavy);
      // stopgap until fx adds blood / feathers particles
      particles.emit(h.target.fx === 'blood' || h.target.fx === 'feathers' ? 'chips' : h.target.fx, h.point, _d.copy(h.dir).negate().setY(0.6).normalize(), h.heavy ? 26 : 14);
      particles.emit('dust', h.point, _d.set(0, 1, 0), h.heavy ? 6 : 2);
      wildlife.alarm(h.point, !h.target.alive() ? 30 : h.heavy ? 18 : 10); // a falling tree or smashed prop carries furthest
      if (h.target.kind === 'tree') particles.emit('needles', _v.set(h.target.x, h.target.y0 + 4, h.target.z), _d.set(0, -1, 0), h.heavy ? 60 : 18);
    }
    rig.update(real, knight.position, rig.mode === 'first' ? avatar.head(eye) : null, input.sprint && controller.speed > 5);
    shake.apply(camera, real, t);
  }
  particles.update(dt);
  impact.update(real);

  // shadow frustum follows the knight, snapped to shadow texels so edges don't crawl
  const texel = (2 * SHADOW_HALF) / sun.shadow.mapSize.x;
  sun.target.position.set(snap(knight.position.x, texel), knight.position.y, snap(knight.position.z, texel));
  sun.position.copy(sun.target.position).add(SUN_OFFSET);

  // camera angular speed (rad/s) drives the Kuwahara radius falloff (R2)
  camera.getWorldDirection(fwd);
  const ang = Math.acos(THREE.MathUtils.clamp(fwd.dot(prevFwd), -1, 1));
  P.camSpeed.value = THREE.MathUtils.lerp(P.camSpeed.value, real > 0 ? ang / real : 0, 0.25);
  prevFwd.copy(fwd);

  if (!busy) { world.update(t, dt, camera); wildlife.update(t, dt, camera); }
  pipeline.render();

  fpsAcc += real; fpsFrames++;
  if (fpsAcc > 0.5) {
    fps = fpsFrames / fpsAcc; fpsAcc = 0; fpsFrames = 0;
    hud.innerHTML =
      `${backend} | ${onIGPU ? `<span class="bad">${gpu} (iGPU: enable chrome://flags/#force-high-performance-gpu)</span>` : gpu}\n` +
      `${fps.toFixed(0)} fps | ${renderer.domElement.width}x${renderer.domElement.height} | kuwahara ${P.quality} @${P.scale} | seed ${seed}\n` +
      (busy ? `building world ${seed}...\n` : '') +
      (orbitMode ? '' : `${input.locked() ? 'WASD move | Shift sprint | Space jump | Ctrl/C roll | LMB attack | V 1st/3rd | T on-twos | Esc release mouse' : 'click the view to control the knight'}
`) +
      `gpu ${renderer.info.render.timestamp ? renderer.info.render.timestamp.toFixed(1) + ' ms' : 'n/a'} | draws ${renderer.info.render.drawCalls} | tris ${(renderer.info.render.triangles / 1e3).toFixed(0)}k | cam ${P.camSpeed.value.toFixed(2)} rad/s`;
  }
});

// dev handle for console tuning: dbg.P.ca.value = 0 etc.
Object.assign(window, { dbg: { P, rebuild, camera, controls, scene, renderer, fogDensity, groundFogDensity, groundFogHeight, fogColor, sun, rim, controller, rig, knight, avatar, hemi, physics, combat, regenerate, get world() { return world; }, get wildlife() { return wildlife; } } });
