import * as THREE from 'three/webgpu';
import { color, fog, uniform, densityFogFactor, exponentialHeightFogFactor, mix, normalWorld, smoothstep, positionWorld, cameraPosition } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Inspector } from 'three/addons/inspector/Inspector.js';
import { createPipeline, type Quality } from './painterly/pipeline';
import { createWorld } from './world';
import { fogDrift, clouds, wind } from './world/wind';
import { loadAvatar, type AvatarInput } from './game/avatar';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { assetUrl } from './assets';
import { createInput } from './game/input';
import { Controller, tuning } from './game/controller';
import { CameraRig } from './game/camera';
import { createPlayer } from './game/player';
import { comboSelfCheck } from './game/moves';
import { Combat, type Target } from './game/combat';
import { Physics, Character } from './physics/physics';
import type { Wildlife } from './world/wildlife';
import { SwordTrail } from './fx/trail';
import { Particles } from './fx/particles';
import { Shake } from './fx/shake';
import { ImpactFX } from './fx/impact';
import { createFx, fxTuning, fxSelfCheck } from './fx/fx';
import { createEnemies, enemiesSelfCheck } from './game/enemies';
import { createAudio } from './audio/audio';
import { audioSelfCheck } from './audio/pick';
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
// + radial range fog (M6): everything is fully fogged before the streamed chunk ring ends (>= 96 m), so chunks never
// pop in visibly; view-z fog alone leaves the screen edges at ~0.7 of that distance
const fogNear = uniform(70), fogFar = uniform(98);
scene.fogNode = fog(fogColor, (densityFogFactor(fogDensity) as N).max((exponentialHeightFogFactor(groundFogDensity, groundFogHeight) as N).mul(fogDrift()).clamp(0, 1))
  .max(smoothstep(fogNear, fogFar, (positionWorld as N).distance(cameraPosition))));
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

// --- world + physics (M6): infinite seeded forest streamed in 32 m chunks around the knight (world/index.ts);
// reset in place when the seed changes (side menu > World)
const physics = await Physics.create();
const combat = new Combat();
const [world, avatar] = await Promise.all([createWorld(scene, { physics, combat, player: new THREE.Vector3(), seed }), loadAvatar()]);
const ground = world.ground;
const knight = avatar.object;
knight.traverse((o) => {
  const m = (o as THREE.Mesh).material as THREE.MeshStandardNodeMaterial | undefined;
  if ((o as THREE.Mesh).isMesh && m) { m.envMap = env; m.envMapIntensity = 0.8; }
});
knight.position.set(0, ground(0, 0), 0);
groundFogHeight.value = knight.position.y + 1.6;
scene.add(knight);
/** crows and deer herds of the loaded regions (the world spawns and drops them with their region) */
const wildlife: Wildlife = world.wildlife;

// --- player + cameras (M2). ?orbit = free look-dev orbit camera instead
const character = new Character(physics, tuning.radius, tuning.height, knight.position);
const controller = new Controller(character);
controller.place(0, ground(0, 0) + 0.05, 0);
/** camera spring arm vs everything solid (trunks, rocks, felled logs, terrain) */
const armRay = (o: THREE.Vector3, d: THREE.Vector3, len: number, pad: number) => {
  const h = physics.ray(o, d, len + pad);
  return h ? Math.max(0.3, h.distance - pad) : len;
};
const rig = new CameraRig(camera, ground, armRay);
rig.yaw = Math.PI / 4; // face the flower meadow
const input = createInput(renderer.domElement);
/** knight health, guard / parry / dodge, death + respawn: the PlayerApi the enemies get */
const spawnAt = new THREE.Vector3();
const player = createPlayer(controller, avatar, () => spawnAt.set(0, ground(0, 0) + 0.05, 0));
const orbitMode = qs.has('orbit');
/** M5: troll / bear / spiders / undead, spawned in the fog ring around the knight */
const makeEnemies = () => createEnemies({ scene, combat, player, ground, collidersNear: (x, z, r, out) => world.collidersNear(x, z, r, out), seed });
let enemies = await makeEnemies();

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
/** presentation: listens to the game bus (hits, kills, blocks, hurts, falls) and drives the pieces above + blood decals */
const fx = createFx({ scene, camera, P, ground, shake, impact, particles, trail });
/** music / SFX / ambience off the same bus; unlocks itself on the first click or key; silent if the audio wasn't built */
const audio = await createAudio();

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
const combatP = { hitstop: 1 };
fxf.add(combatP, 'hitstop', 0, 2).name('hit-stop x');
fxf.add(player, 'god').name('god mode');
fxf.add(fxTuning, 'splatChance', 0, 1).name('blood splats');
fxf.add(fxTuning, 'zoomPunch', 0, 0.15).name('zoom punch');
const af = gui.addFolder('Audio');
for (const k of ['master', 'music', 'sfx', 'ambience'] as const) af.add(audio.params, k, 0, 1).name(k);
af.add(audio.params, 'mute').name('mute');

/** swap the world for another seed: same knight and physics instance; everything streamed is dropped and rebuilt
 * around spawn (the world removes its own combat targets and wildlife) */
async function regenerate(next: number) {
  if (busy) return;
  busy = true;
  try {
    seed = worldP.seed = next;
    fx.clear();
    enemies.dispose();
    await world.reset(seed);
    enemies = await makeEnemies();
    controller.place(0, ground(0, 0) + 0.05, 0);
    if (player.alive) avatar.revive(); // place() lands without a 'landed' event: drop any jump / plunge pose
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
let slowT = 0; // s left of finisher slow motion (real time)
const ai: AvatarInput = { speed: 0, state: 'ground', jumped: false, landed: false, rolled: false, attack: false, chop: false, stance: null };
const stance = new THREE.Vector2();
const crowdBuf: Target[] = [];
const isFoe = (t: Target) => t.kind === 'enemy' || t.kind === 'creature' || t.kind === 'dummy';
const isStaggered = (t: Target) => t.kind === 'enemy' && t.staggered === true;
const yawTo = (t: Target) => Math.atan2(t.x - controller.pos.x, t.z - controller.pos.z);
const snap = (v: number, q: number) => Math.round(v / q) * q;

renderer.setAnimationLoop(() => {
  clock.update();
  const real = Math.min(clock.getDelta(), 0.1);
  const t = clock.getElapsed();
  const dt = hitStop > 0 || busy ? 0 : real * (slowT > 0 ? 0.3 : 1) * fx.timeScale(); // busy: no terrain to stand on while a new world builds
  hitStop = Math.max(0, hitStop - real);
  slowT = Math.max(0, slowT - real);

  if (orbitMode) {
    controls.autoRotate = test.stressOrbit;
    controls.autoRotateSpeed = test.orbitSpeed;
    controls.update(real);
    const minY = ground(camera.position.x, camera.position.z) + 0.6;
    if (camera.position.y < minY) camera.position.y = minY;
    avatar.update(dt, { speed: 0, state: 'ground', jumped: false, landed: false, rolled: false, attack: false, chop: false }); // idle for look-dev
  } else {
    const { dx, dy } = input.takeLook();
    rig.look(dx, dy);
    if (input.take('toggleView')) rig.mode = rig.mode === 'third' ? 'first' : 'third';
    if (input.take('toggleTwos')) twos = !twos;
    avatar.twos = twos && rig.mode === 'third'; // first-person eye rides the head bone: keep it at 60 Hz
    // soft lock-on: the closest foe in front of the camera within 5 m, else anything hittable within 3.2 m.
    // A tree in reach turns a light into a chop, a staggered enemy in reach into a finisher.
    const foe = combat.aim(controller.pos, rig.yaw, 5, 1.2, isFoe);
    const aimT = foe ?? combat.aim(controller.pos, rig.yaw, 3.2, 1.3);
    const chopT = foe ? null : combat.aim(controller.pos, controller.yaw, 1.6, 1.0, 'tree'); // fighting beats chopping
    const execT = combat.aim(controller.pos, controller.yaw, 2.6, 1.1, isStaggered);
    const attack = input.take('attack'), heavy = input.take('heavy'), kick = input.take('kick');
    const s0 = avatar.strike(), id0 = s0?.id ?? -1; // strike() is a shared object: keep the id, not the ref
    // a chop / finisher faces its own target, not the camera aim
    const faceT = (s0?.kind === 'chop' || avatar.move === 'execute') && combat.chopTarget?.alive() ? combat.chopTarget : aimT;
    const guard = avatar.guard >= 0;
    acc += dt;
    while (acc >= STEP) {
      prevPos.copy(controller.pos);
      if (player.alive) rig.moveDir(input.moveX, input.moveY, wish); else wish.set(0, 0);
      const d = avatar.drive;
      // facing: hurt = hold; first person = camera; attacking = the target, else the camera aim when planted, else motion;
      // guarding = the target or the camera (strafe and backpedal instead of turning away)
      const face = d.lock ? controller.yaw : rig.mode === 'first' ? rig.yaw
        : d.face ? (faceT ? yawTo(faceT) : d.scale < 0.5 || wish.lengthSq() < 0.01 ? rig.yaw : null)
        : guard ? (aimT ? yawTo(aimT) : rig.yaw) : null;
      const jump = input.take('jump'), roll = input.take('roll');
      controller.step(STEP, wish, input.sprint && !guard, jump && !d.lock, roll && !d.lock, face, d);
      physics.step(STEP);
      ev.jumped ||= controller.jumped; ev.landed ||= controller.landed; ev.rolled ||= controller.rolled;
      acc -= STEP;
    }
    knight.position.lerpVectors(prevPos, controller.pos, acc / STEP); // render-interpolated
    knight.rotation.y = controller.yaw; // first person keeps the body (the avatar collapses only the head)
    const cy = Math.cos(controller.yaw), sy = Math.sin(controller.yaw);
    stance.set(controller.vel.x * cy - controller.vel.z * sy, controller.vel.x * sy + controller.vel.z * cy); // knight-local: x left, y forward
    let crowd = 0;
    for (const c of combat.near(controller.pos.x, controller.pos.z, 3.5, crowdBuf)) if (isFoe(c)) crowd++;
    const alive = player.alive;
    ai.speed = controller.speed; ai.state = controller.state;
    ai.jumped = ev.jumped; ai.landed = ev.landed; ai.rolled = ev.rolled;
    ai.attack = attack && alive; ai.heavy = heavy && alive; ai.kick = kick && alive; ai.block = input.block && alive;
    ai.chop = !!chopT; ai.execute = !!execT; ai.sprint = input.sprint; ai.crowd = crowd;
    ai.reach = aimT ? Math.hypot(aimT.x - controller.pos.x, aimT.z - controller.pos.z) - aimT.r : Infinity;
    ai.stance = guard ? stance : null; ai.firstPerson = rig.mode === 'first';
    avatar.update(dt, ai);
    // a finisher / chop binds its target on the frame the move starts (buffered and chained presses fire frames later)
    const s1 = avatar.strike();
    if (s1 && s1.id !== id0) { if (s1.attack === 'execute') combat.chopTarget = execT; else if (s1.kind === 'chop') combat.chopTarget = chopT; }
    ev.jumped = ev.landed = ev.rolled = false;
    player.update(real);
    rig.push = avatar.move === 'execute' ? 1 : 0; // finisher: camera pushes in

    // --- combat: swept blade / kick cone / slam radius -> hits -> hit-stop, shake, impact frame, particles
    knight.updateMatrixWorld(true);
    avatar.blade(hilt, tip);
    const strike = avatar.strike();
    trail.push(hilt, tip, !!strike?.active && strike.hit === 'blade' && rig.mode === 'third', t);
    // FX / audio react to combat's own 'hit' event; here only the simulation side: hit-stop, finisher slow-mo, alarm
    for (const h of combat.update(strike, hilt, tip, controller.pos, controller.yaw)) {
      const kill = !h.target.alive();
      hitStop = Math.max(hitStop, Math.max(h.hitstop, fx.hitstopFor(h.weight ?? (h.heavy ? 1 : 0.4), kill)) * combatP.hitstop);
      if (h.strike.attack === 'execute') slowT = 0.7; // after the freeze, a beat of slow motion
      wildlife.alarm(h.point, kill ? 30 : h.heavy ? 18 : 10); // a falling tree or smashed prop carries furthest
    }
    rig.update(real, knight.position, rig.mode === 'first' ? avatar.head(eye) : null, input.sprint && controller.speed > 5);
    shake.apply(camera, real, t);
    audio.update(camera, real);
  }
  fx.update(dt, real);

  // shadow frustum follows the knight, snapped to shadow texels so edges don't crawl
  const texel = (2 * SHADOW_HALF) / sun.shadow.mapSize.x;
  sun.target.position.set(snap(knight.position.x, texel), knight.position.y, snap(knight.position.z, texel));
  sun.position.copy(sun.target.position).add(SUN_OFFSET);

  // camera angular speed (rad/s) drives the Kuwahara radius falloff (R2)
  camera.getWorldDirection(fwd);
  const ang = Math.acos(THREE.MathUtils.clamp(fwd.dot(prevFwd), -1, 1));
  P.camSpeed.value = THREE.MathUtils.lerp(P.camSpeed.value, real > 0 ? ang / real : 0, 0.25);
  prevFwd.copy(fwd);

  if (!busy) { world.update(t, dt, camera, knight.position); wildlife.update(t, dt, camera); if (!orbitMode) enemies.update(t, dt, camera); }
  pipeline.render();

  fpsAcc += real; fpsFrames++;
  if (fpsAcc > 0.5) {
    fps = fpsFrames / fpsAcc; fpsAcc = 0; fpsFrames = 0;
    hud.innerHTML =
      `${backend} | ${onIGPU ? `<span class="bad">${gpu} (iGPU: enable chrome://flags/#force-high-performance-gpu)</span>` : gpu}\n` +
      `${fps.toFixed(0)} fps | ${renderer.domElement.width}x${renderer.domElement.height} | kuwahara ${P.quality} @${P.scale} | seed ${seed}\n` +
      (busy ? `building world ${seed}...\n` : '') +
      (orbitMode ? '' : `${input.locked() ? 'WASD move | Shift sprint | Space jump | Ctrl/C roll | LMB attack (hold: heavy) | E heavy | F kick | RMB/Q guard | V 1st/3rd | T on-twos | Esc release mouse' : 'click the view to control the knight'}
`) +
      `gpu ${renderer.info.render.timestamp ? renderer.info.render.timestamp.toFixed(1) + ' ms' : 'n/a'} | draws ${renderer.info.render.drawCalls} | tris ${(renderer.info.render.triangles / 1e3).toFixed(0)}k | cam ${P.camSpeed.value.toFixed(2)} rad/s`;
  }
});

// dev handle for console tuning: dbg.P.ca.value = 0 etc.
Object.assign(window, { dbg: { P, rebuild, camera, controls, scene, renderer, fogDensity, groundFogDensity, groundFogHeight, fogColor, sun, rim, controller, rig, knight, avatar, hemi, physics, combat, regenerate, world, get worldStats() { return world.stats(); }, fogNear, fogFar, get wildlife() { return wildlife; } } });
// combat test hooks: dbg.input.press('attack' | 'heavy' | 'kick' | 'block' | 'jump' | 'roll'), dbg.input.hold('block', true), dbg.input.move(0, 1)
Object.assign((window as unknown as { dbg: object }).dbg, { player, input, comboSelfCheck, fx, fxSelfCheck, fxTuning, enemiesSelfCheck, audio, audioSelfCheck, get enemies() { return enemies; } });
