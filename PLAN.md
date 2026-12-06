# Painterly Knight Sandbox: Feasibility & Build Plan

*Researched 2026-12-06. Library versions and licenses were checked against npm, GitHub and itch.io on that date.*

---

## 1. Verdict

**Yes, you can build this, and Three.js is the right place to start.**

Every visual technique in the reel has a real-time Three.js equivalent. Most of them ship as built-in nodes in three.js r187. The one piece you write yourself is a single ~150-line shader (Kuwahara).

The hard parts are not "can it render". They are:

1. Keeping the painterly filter from **flickering** under a fast combat camera. The reel only uses slow still-life cameras.
2. Getting asset quality high enough that the result reads as *painted*, not as *a filter over an asset flip*.
3. Keeping 60 fps with a dense forest **plus** the post chain.

All three risks get tested in week 1 (milestone M1), before the bulk of the work starts.

**Platform:** prototype in **vanilla Three.js (WebGPU + TSL)**. Move to Unreal only if one of the triggers in §4 fires. Your laptop is below Unreal 5's recommended spec, so that move would also mean a hardware upgrade.

**Timeline (solo, full-time, with me writing most of the code):**
- **v0.1 vertical slice:** 3-4 weeks. One seeded forest area, the knight, combat, one enemy type, tree cutting, and the full look.
- **Full-feature prototype:** 8-12 weeks. Infinite streaming world, more moves, enemy variety, polish.

---

## 2. What the reel actually is (style decode)

The reel is a **Blender EEVEE "2.5D realtime"** showcase. It is real-time 3D with a painterly post-process on top, not hand-painted 2D. The node graphs are visible on screen, so the recipe is known:

| Layer | What they did in Blender | Three.js equivalent |
|---|---|---|
| **Compositor chain** | Lens Distortion (dispersion) → Glare/Bloom → **Kuwahara (Anisotropic, size 8-15)** → Diamond Sharpen → mix with a 2nd Kuwahara | `RenderPipeline`: `bloom()` → **custom anisotropic Kuwahara node** → `sharpen()` (RCAS) → `chromaticAberration()` |
| **Brushy materials** | Base texture + Geometry → Noise → Voronoi → *Linear Light* into Normal; ColorRamp → Roughness | `MeshStandardNodeMaterial` with `normalNode` perturbed by `mx_worley_noise` + `mx_fractal_noise` (same linear-light blend); colour ramp on roughness |
| **Lighting** | Two complementary lights: warm/magenta key plus cool **blue rim** (labelled "light" / "Blue light" in the onion shot) | Directional key + rim light, plus a fresnel rim term in the material |
| **Linework** | Grease Pencil white rim strokes and doodles | Sobel edges on depth + normals with noise wobble stepped at 8-12 fps, drawn **after** Kuwahara; inverted-hull outline on the knight |
| **Glow** | Emissive / transmissive objects (pumpkin, onion, jar) | Emissive mask channel → selective bloom (the blue flowers) |
| **Surface** | Watercolour / paper grain backgrounds | Screen-space CC0 paper texture (ambientCG) + `film()` grain |
| **Grass + flowers shot** | Dense **spiky clump** grass, glassy blue flowers with white rims, firefly sparkles | Instanced spiky grass clumps, emissive blue flowers, a Points sparkle field. This shot is the template for your forest. |

**Your forest's colour script:** take the reel's treatment but invert its saturation. Use desaturated, foggy greens (height fog applied **inside the materials**, so it gets painted too). The blue flowers are the only fully saturated element, kept vivid through the emissive mask and bloom. A 3D LUT does the final grade.

---

## 3. Honest risk list (ranked)

| # | Risk | Mitigation |
|---|---|---|
| R1 | **Chrome runs WebGPU on your Intel UHD, not the RTX 3050.** On the iGPU, Kuwahara costs 30-55 ms and the look would seem "impossible". | Windows Settings → System → Display → Graphics → Chrome → **High performance**. Show `adapter.info` on the HUD at every boot. Also update the 2021 Intel driver, because old drivers can get WebGPU blocklisted. |
| R2 | **Kuwahara flicker under fast camera motion** (the reel's cameras barely move) | Scale the filter radius down with camera angular velocity. Use a "keep crisp" mask (smaller radius) on the knight, enemies and attack telegraphs, and a smaller radius in first person. Accept some stepped "boil" as part of the style. |
| R3 | **Art input decides the look.** Low-poly CC0 packs under a filter can read as cheap. | Lock one target frame and palette first. Add colour jitter and brushy normals to every material. Compare against a reel frame at every milestone. The knight is the one asset worth paying for or customising. |
| R4 | **Free animation tiers aren't "quick and agile" enough** (dodge, heavy and light chains are in the paid tiers) | ~$25-50 for the Quaternius paid tiers. Agility mostly comes from hit-stop, input buffering, cancel windows, scripted lunge/dodge curves and animating on twos, not from the clips. |
| R5 | **First person with full-body third-person clips** (swings leave the frame, camera clips into the helmet) | Ship a crude first-person toggle in v0.1 (camera at a stabilised head socket, head hidden). A proper first-person arms rig is v0.3+, because no good free first-person sword set exists. |
| R6 | **Thin grass blades turn to noise under Kuwahara**, and wind motion isn't in the velocity buffer | 20-40k chunky spiky clumps, like the reel, instead of 100k thin blades. Skip TRAA in v0.1. |
| R7 | **WebGPU per-draw CPU cost** (reported at ~2x WebGL) and shader-compile hitches | Every tree, grass clump and flower goes through `InstancedMesh`/`BatchedMesh`. Warm shaders with `compileAsync` behind a loading screen. Hit flash uses one shared material with a per-object uniform. |
| R8 | **AI assistants (me included) mix up old three.js APIs with the WebGPU/TSL ones** (`EffectComposer`, `ShaderMaterial`, `onBeforeCompile` and `PostProcessing` don't work on WebGPURenderer) | Pin `three@0.187.0`. Add a `CLAUDE.md` rule: only use APIs that exist in `node_modules/three`, and copy patterns from the r187 `examples/webgpu_*` files. |

---

## 4. Platform: Three.js now, Unreal maybe later

| | **Three.js (recommended now)** | **Unreal Engine 5.8** |
|---|---|---|
| Time to first playable | Days. Hot reload, and I can write and run it end to end | Weeks. Editor workflow, C++/Blueprint |
| Painterly look | Yes. Custom Kuwahara node + built-in bloom/CA/sharpen/LUT/fog | Yes, and faster. Post-process material (paid Fab Kuwahara ~1.5 ms @1080p) |
| Dense foliage | Hand-rolled instancing/LOD. Fog hides the far distance | Nanite + PCG, much denser |
| Animation | AnimationMixer + a hand-written state machine. No motion matching or IK | Motion matching (Game Animation Sample), Control Rig, IK Retargeter |
| Shipping | Instant web link; desktop via Tauri | Native builds, Steam/console |
| **Your hardware** (RTX 3050 Laptop 4 GB, 16 GB RAM, i7-11800H) | Fine on the dGPU | **Below Epic's recommended spec** (32 GB RAM, 8 GB+ VRAM). Shader compiles and Lumen would hurt |
| Status | r187, actively developed | 5.8 is the **last planned major UE5 release**; UE6 is next |

**Rejected for now:**
- **React Three Fiber:** its v10 is in beta (WebGPU migration), `@react-three/rapier` is stale, and a hit-stop game loop is simpler to write imperatively.
- **Babylon / PlayCanvas / Godot / Unity:** a worse web story or a worse path to Unreal, and no advantage for this look.

**Move to Unreal when any of these happens:**
1. You want Steam or console with hours of content, and a web link no longer matters.
2. After half-res post, LOD and instancing you still can't hold 60 fps @1080p on an RTX 3060-class GPU, **and** the profiler blames geometry or draw calls, not post.
3. You need motion matching, full-body IK, ragdoll or physical-animation blending, and each would take more than 2 weeks to hand-roll.
4. The world must stream beyond ~2-4 km.
5. You need multiplayer.
6. Artists or designers join and need an editor.
7. Upgrade the PC first in any case.

**What carries over to Unreal:**
- **Survives:** Blender source files, meshes, animations (export FBX for Unreal), textures, procedural maths and seeds, JSON tuning data (attack timings, hit-stop and shake values become DataTables), shader maths, and all the design work.
- **Rewritten:** the TypeScript code, the post chain and the VFX. Expect 4-8 weeks to reach parity.

---

## 5. Tech stack (pin these)

| Purpose | Pick | License |
|---|---|---|
| Engine | `three@0.187.0`: `WebGPURenderer` + TSL + `RenderPipeline` (falls back to WebGL2 automatically) | MIT |
| Build | Vite 8 + TypeScript | MIT |
| Physics | `jolt-physics@1.1.2` (wasm-compat build): `CharacterVirtual`, heightfield, convex hulls, static triangle meshes, ray casts. Replaced Rapier: better character controller and stacking, still no SharedArrayBuffer needed | MIT |
| Noise | `simplex-noise@4.0.3` + seeded PRNG | MIT |
| Debug UI | `lil-gui` + the r187 Inspector addon + GPU timestamp queries on the HUD | MIT |
| Particles | Own instanced sprite pool in v0.1. `three.quarks@0.18` later, once its WebGPU support is confirmed | MIT |
| Audio | three.js built-in WebAudio + Kenney CC0 SFX (ZzFX for placeholders) | MIT / CC0 |
| Asset pipeline | Blender (source of truth) → glTF → `@gltf-transform/cli` (prune unused clips, meshopt, KTX2) | MIT |

**Skipped in v0.1** (add when a real need shows up): InstancedMesh2 (no WebGPU support), three-bvh-csg, three-pinata, impostors, navmesh, yuka, xstate, TRAA, the 2nd Kuwahara pass, compute shaders.

---

## 6. Assets & animation (all CC0 unless noted)

| Need | Pick | Cost |
|---|---|---|
| **Skeleton + ~250 clips** (sword light/heavy combos with recovery clips, block, dash, dodge, roll, sprint, jump, hit reacts, death, **TreeChopping_Loop**, zombie locomotion for enemies) | [Quaternius Universal Animation Library 1 + 2](https://quaternius.itch.io/universal-animation-library-2) | Free tier covers v0.1 basics. Pro/Source ~$10-15 each |
| **Knight body** (same rig, no retargeting) | [Quaternius Modular Character Outfits – Fantasy](https://quaternius.itch.io/modular-character-outfits-fantasy) | Knight outfit ~$20 tier (Ranger/Peasant free) |
| Zero-cost fallback | [KayKit Adventurers Knight + Character Animations](https://kaylousberg.itch.io/kaykit-character-animations) (chibi proportions, different rig) | Free |
| Sword | KayKit Adventurers swords on the `hand_r` socket | Free |
| Enemies | Same Quaternius base body, dark outfit/tint, zombie clips. Same rig, so no retargeting | Free |
| Trees / rocks / plants | [Quaternius Stylized Nature MegaKit](https://quaternius.com/packs/stylizednaturemegakit.html) + KayKit Forest; or procedural trees via [ez-tree](https://github.com/dgreenheck/ez-tree) (MIT) | Free tier / free |
| Grass technique | Port the vertex logic from [Bruno Simon's folio-2025 Grass](https://github.com/brunosimon/folio-2025) (MIT, TSL, no compute) | Free |
| Kuwahara port source | [Acerola's AnisotropicKuwahara.shader](https://github.com/GarrettGunnell/Post-Processing) (MIT). Use [Maxime Heckel's article](https://blog.maximeheckel.com/posts/on-crafting-painterly-shaders) as the explainer only (its code license is unverified) | Free |
| Comic FX references | Godot CC0 [manga impact](https://godotshaders.com/shader/screen-sampled-black-and-white-manga-hit-impact-post-process-shader/) + [radial speedlines](https://godotshaders.com/shader/radial-speedlines/) shaders (check each license tag before porting) | Free |
| Paper texture | ambientCG Paper00x | Free |
| Onomatopoeia font | Bangers (SIL OFL) | Free |

**Licence rules:**
- **Mixamo:** private builds only. A public web build exposes the raw GLBs, which is a grey area against Adobe's no-redistribution clause.
- **AGPL and GPL Kuwahara code:** never copy it. That includes Blender's own compositor code.
- **Sonniss SFX:** never commit to a public repo.

**Custom signature moves (later):**
- Phone video → Rokoko Vision (small free tier) → retarget in Blender → **hand-exaggerate the key poses**. Raw mocap reads too realistic for comic smears.
- Or hand-key them in Cascadeur Indie ($96/yr).

**Making the knight look "AAA":** this is where money or effort pays off most. Options:
- Customise the Quaternius knight's colours and textures in Blender.
- Buy a stylised knight on Fab or Sketchfab and auto-rig it to the UAL skeleton.
- Generate one with an image-to-3D tool, then rig it to the same skeleton.

---

## 7. Render pipeline (order matters)

```
1  Scene pass, MRT: colour | view normal | depth | emissive/"keep-crisp" mask
     materials: brushy noise normals, colour ramp, fresnel rim, in-material height fog
2  Selective bloom on the emissive mask (flowers, sparks)          -> before Kuwahara, so glows get painted
3  Structure tensor @ 0.5x -> separable blur
4  Anisotropic Kuwahara @ 0.5x, 8 sectors, fixed sample grid
     radius shrinks on the keep-crisp mask, in first person and with camera angular velocity
     quality tiers: off / 4-sector generalized / 8-sector anisotropic
5  sharpen() RCAS 0.2-0.5                                          -> Diamond Sharpen
6  Sobel outlines on full-res depth+normal, wobble stepped @ 10 fps -> Grease Pencil look
   + inverted-hull outline on knight and sword
7  VFX composite: sword ribbon trails, sparks, wood chips, ComicFX pass
     (impact frames, radial speed lines, halftone; full-screen flashes capped at 3/s)
8  chromaticAberration()                                            -> Lens Distortion
9  Tone map (AgX) -> lut3D() grade: dull greens, vivid blue
10 Paper texture overlay + film grain + vignette
11 DOM overlay: "SLASH!" pops, damage numbers, HUD
```

**Rule:** anything that must look painted (fog, bloom) goes **before** Kuwahara. Anything that must stay crisp (lines, VFX, UI) goes **after** it.

**GPU budget (RTX 3050 dGPU, 1080p, 60 fps = 16.6 ms):**

| Item | Budget |
|---|---|
| World | ~6 ms |
| Grass | ~2 ms |
| Shadows | ~2 ms |
| Bloom + Kuwahara | ≤ 5 ms (Kuwahara alone ≤ 4 ms) |
| **Total GPU** | **≤ 12 ms** |

**Scene limits:**
- Draw calls: ≤ 120 main pass, ≤ 40 shadow pass.
- Triangles: ≤ 1.5M on screen.
- Active enemies: 8-10.
- Live dynamic physics bodies: ≤ 100.

---

## 8. Game systems design (v0.1 scope)

**Core loop:**
- **Fixed 60 Hz simulation** with an accumulator, so 120/144 Hz laptop panels don't change gameplay.
- Hit-stop scales the simulation dt, and physics steps with that same dt.
- World seed comes from the URL (`?seed=123`), so any bug can be reproduced.

**Knight controller:**
- Jolt `CharacterVirtual` capsule: walk, sprint, jump, roll/dodge using authored displacement curves; attacks drive a lunge (root-motion push) and slow or plant the legs.
- Pointer Lock with `unadjustedMovement` for raw mouse look. Gamepad later.

**Cameras:**
- **Third person:** spring arm with an over-shoulder offset and a sphere-cast against trees so the camera never clips.
- **First person:** camera on a stabilised head socket of the same body, with head and helmet hidden. Toggle with `V`.

**Animation:**
- `AnimationMixer` + a ~200-line state machine: Locomotion / Attack(n) / Dodge / Block / HitReact / Dead.
- Per-clip timing JSON (wind-up / active / recovery / cancel windows).
- 150 ms input buffer.
- Masked upper-body layer so the knight can attack while moving.
- **"Animate on twos" toggle:** the mixer steps at 12 Hz while camera, trails and VFX run at 60 Hz. This gives the Spider-Verse feel.

**Combat:**
- Swept-blade hit test: hilt→tip segment between frames, sub-stepped by angular delta, tested against capsules.
- Data-driven attack table: damage, poise damage, hit-stop ms, shake trauma, knockback.
- Enemies have poise, stagger, knockback along the swing tangent, a 1-frame white hit flash, and death.

**Comic juice:**
- Hit-stop (60-120 ms).
- Trauma-model camera shake.
- FOV punch.
- Custom two-edge sword ribbon trail (spline-smoothed).
- Impact frames and radial speed lines on heavy hits.
- Spark and wood-chip bursts.
- "SLASH!/THWACK!" DOM pops.
- Accessibility toggles for flashing and shake.

**Forest world:**
- fbm terrain with domain warp.
- Biome masks for forest density, clearings and flower patches.
- Hash-seeded jittered-grid scatter (seamless across chunks).
- One `InstancedMesh` per tree variant.
- Camera-following spiky grass field and one shared wind texture driving grass, flowers and leaves.
- Blue flowers: emissive, swaying, pulsing with a per-instance phase, sparkle particles. Fireflies as a Points field.
- Fog ends at ~110 m, which hides chunk edges and removes the need for far LOD.

**Tree cutting:**
- Each tree variant is pre-split at load into **stump + top**, with cap discs.
- A tree takes 2-3 hits (hit-stop + chips each time).
- On the last hit: hide the instance, add a stump, and spawn the top as a Jolt body that pivots on its foot away from the swing.
- No runtime CSG.

**Enemies:**
- Spawned in a ring inside the fog, despawned when far away.
- State machine: wander → notice → chase → wind-up → attack → recover → stagger → dead.
- Seek + separation + raycast avoidance. No navmesh in v0.1.

---

## 9. Milestones (ordered to kill risk first)

| # | Milestone | Days | Exit criteria |
|---|---|---|---|
| **M0** | Setup: `git init`, Vite + TS, pinned three/rapier, `CLAUDE.md` API rule, force the dGPU, adapter info + GPU timings + lil-gui on the HUD | 0.5 | Spinning cube on the RTX 3050, timings visible |
| **M1** | **Look-dev spike (kill-or-commit gate):** a static patch (terrain, a few trees, flowers, knight in T-pose, fog) through the full post chain. Generalized Kuwahara first, anisotropic second. | 3-4 | Side by side with a reel frame it reads as the same family; Kuwahara ≤ 4 ms; a fast camera orbit is acceptable. **If not**, try a lower radius or resolution. If it still fails, *that* is the real signal for Unreal. |
| **M2** | Knight: GLB + sword socket, locomotion blend, roll, Rapier controller, both cameras, on-twos toggle | 3-4 | Running around the patch feels responsive |
| **M3** | Combat core: attack table, swept blade, 3-hit combo, hit-stop, shake, trail, impact frames and speed lines | 4-5 | Swinging at a dummy feels punchy |
| **M4** | Forest sandbox: scatter, grass, flowers + sparkles, tree felling, nearby tree colliders | 4-5 | Can chop down trees and watch them topple |
| **M5** | Enemies: spawner, state machine, poise/stagger/knockback, hit flash, death | 3-4 | **v0.1 done (~3-4 weeks):** 60 fps @1080p, 5 fun minutes |
| M6 | Infinite world: 32 m chunks built in a Web Worker, 7×7 ring, felled trees remembered for the session | 5 | Walk forever, no hitches |
| M7 | Content + juice: paid clips (dodge, heavy, block), wood chips and leaves, onomatopoeia, audio, gamepad + rumble, accessibility toggles | 5-10 | Feels like a game, not a tech demo |
| M8 | Performance and quality tiers (including an iGPU tier), shader warm-up, KTX2/meshopt | 3-5 | Runs on the Intel UHD at a lower tier |
| M9 | Platform decision against the §4 triggers | — | Stay on Three.js or plan the Unreal move (upgrade the PC first) |

**Progress (2026-12-06):**
- **M0 and M1:** done.
- **M2:** done. The controller is a Jolt `CharacterVirtual` on a heightfield, with static cylinders for trunks and rocks and triangle meshes for ruins.
- **M3:** done.
  - The attack table, the swept blade and the A-B-C combo (finisher is heavy) are in place.
  - Each attack's damaging arc is measured from the blade-tip speed at load, and the strike runs on its own clock that allows for the crossfade lag.
  - Hits trigger hit-stop, trauma shake, a sword trail, particles, and impact frames with speed lines (capped at 3 flashes/s).
  - A spring training dummy that flashes when hit stands in front of spawn.
- **M4:** done.
  - Chop a fir three times, or hit it with the finisher, and it falls.
  - The stump stays (bark cylinder, end-grain cap, static collider), and the top topples as a slim convex hull. At most 6 felled tops are live.
  - Camp barrels and crates break into pre-split pieces on a debris layer.
- **M5:** done.
  - Troll, bear, spiders and undead (Mesh2Motion clips retargeted onto it) spawn in the fog ring and fight: notice, chase, wind-up tells, attacks, recover, poise and stagger, knockback, hit flash, death clips and corpses.
  - The knight has health, guard, a parry window and i-frame rolls, plus death and respawn (`src/game/player.ts`, the `PlayerApi` the enemies use).
  - Moveset: a light string (slash A/B, finisher C, fore/back slashes, diagonal finisher), roll thrust, sprint dash, heavy slam and sweep, a ground pound when crowded, a plunge from a jump, kick and spin kick, and an execution on staggered enemies.
  - Deer and crows can be killed and keep to their region.
  - Gameplay emits on one event bus (`src/game/events.ts`). FX (`src/fx/fx.ts`) and audio (`src/audio/audio.ts`) only listen.
  - FX: a variety director (no two hits in a row look the same), blood spray, arterial jets, pools and splats, slash streaks, ink splashes, camera kicks, zoom punch, a red screen edge when hurt, and a perfect-parry slow-mo.
  - Audio: three CC-BY music tracks (exploration, plus combat that kicks in at the drum section), 41 SFX banks with shuffle bags and voice limits, and a forest ambience loop.
- **M6:** done; walking 300 m streams in 1.9-6.1 ms per chunk finalize. The first teleport can still hitch once.
  - The world is infinite. 32 m chunks are built by a module Web Worker (`src/world/chunk-worker.ts`) from just the seed and the chunk coordinates. The worker returns terrain, Jolt heightfield samples and scatter lists as transferred typed arrays.
  - A 7×7 ring loads nearest first. At most one chunk is finalized per frame, and chunks unload past 4 rings.
  - Each chunk and each region gets its own physics group. Instances go into one shared `InstancedLOD` per variant.
  - Felled trees are remembered for the session and come back as stumps.
  - Landmarks, camps and herds are planned per 160 m region; the spawn region keeps the old distances. Each one sits on a **flat pad**: the pad is levelled to the average ground height and blends back into the bumpy ground over 8–10 m. The worker and the main thread share one pure `height()` (`src/world/ground.ts`).
  - The patch edge (dip, skirt and controller clamp) is gone. Range fog (70–98 m) hides pop-in, and cull distance is about 110 m.
  - `node scripts/check-world.mjs` checks chunk border seams, flat pads, determinism and felled memory across unload/reload. `dbg.worldStats` shows streaming numbers.
- **World blocks:** the seed picks a landmark (chapel / law ruin / graveyard), a woodcutter's camp, and 3–6 flora kits with a few variants each.
  - Everything comes from built GLBs with LODs; only the files a seed uses are loaded.
  - The seed lives in the side menu and the URL, and regeneration happens in place.
- **Pulled forward from M4/M8:**
  - High-fidelity assets: The Forgotten Knight, the fir pack with LODs, Poly Haven props and ground PBR.
  - Instanced distance LODs.
  - A first iGPU tier: 0.75 render scale, 1024 shadow map, generalized Kuwahara.

---

## 10. Decisions for you

1. **Asset budget:** start free (KayKit chibi knight, or the Quaternius free tiers), or spend about **$45-50** on Quaternius UAL Pro/Source + the Fantasy knight outfit? I recommend the paid tiers once M1 passes; M1 itself works with free assets.
2. **Go-ahead for M0 + M1** (setup + look-dev spike). It's the cheapest way to find out whether the look holds up in motion before building anything else.
