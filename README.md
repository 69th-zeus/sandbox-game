# Painterly Knight

**A third-person action sandbox in an endless, seeded forest that renders like a moving painting.** It runs in the
browser with three.js r187, WebGPU and TSL (three.js's node shader language).

<a href="https://drive.google.com/file/d/13U0LkNy0yAEVomnOiegQcUUFEEG8gfvm/view?usp=sharing">
  <img src="media/combat.gif" alt="The knight fights a troll, spiders and a wendigo in the painterly forest" width="100%">
</a>

▶ **[Watch the gameplay walkthrough (55 s)](https://drive.google.com/file/d/13U0LkNy0yAEVomnOiegQcUUFEEG8gfvm/view?usp=sharing)**

| | |
|---|---|
| ![The knight slashes past a troll in a grassy clearing with a camp behind](media/troll-fight.jpg) | ![A wendigo leaps at the knight mid-swing, with blood splats on the grass](media/wendigo-slash.jpg) |
| ![An impact frame flashes white as a heavy blow lands](media/impact-frame.jpg) | ![The knight runs through a hazy field of blue flowers toward the pines](media/forest-run.jpg) |

---

## Features

- **Painterly rendering.**
  - A custom anisotropic **Kuwahara** filter turns the 3D frame into brush strokes.
  - Brushy materials, painted fog and bloom.
  - Crisp outlines and effects drawn on top.
- **Combat.**
  - Moves: sword strings, held heavies, ground pound, kick and spin kick, plunge (jump + attack), thrust (roll +
    attack), dash strike (sprint + attack).
  - Guard and parry, and executions on staggered enemies.
- **Game feel.** Hit-stop, camera shake, impact frames, zoom punch, weapon trails and blood decals, all adjustable in
  the side menu.
- **Enemies and wildlife.** Troll, bear, spiders, undead and wendigo hunt you through the forest. Deer and crows can be
  hunted. A training dummy stands at spawn.
- **An endless, seeded world.**
  - Terrain streams in around the player.
  - Landmarks (chapel, ruins, graveyard) and woodcutters' camps sit on flattened ground.
  - Each seed picks its own flora.
- **Interactive world.** Trees can be chopped down (three chops) and stay felled for the session. Barrels and crates
  break.
- **Audio.** Music, sound effects and ambience, each with its own volume.
- **Camera options.** First or third person, plus an "on twos" toggle for stepped, hand-animated motion.

---

## How it works

```
input (keyboard / mouse) ──► controller ──► Jolt physics (fixed 60 Hz step)
                                 │
                 moves + combat ─┼─► hit events ──► FX (hit-stop, shake, particles, decals) + audio
                                 │
 enemy brains (state machines) ──┘
                                 ▼
world streaming: a Web Worker generates 32 m chunks around the player → terrain, trees, props, wildlife
                                 ▼
render: brushy materials → scene → fog / bloom → Kuwahara paint filter → sharpen → outlines / VFX / UI
```

1. **The game loop runs at a fixed step.**
   - The renderer draws every display frame, but gameplay advances in fixed 1/60 s steps, so it plays the same on 60 Hz
     and 144 Hz screens.
   - **Hit-stop** sets gameplay time to zero for a few frames after a heavy blow. The camera and effects keep moving,
     which is what makes hits feel heavy.
2. **Input goes through the controller to physics.**
   - Keys and mouse become intents (move, sprint, attack, guard, roll).
   - The controller turns intents into movement and move states. Each move has start-up, active and cancel windows plus
     an input buffer, so combos feel responsive.
   - Jolt's `CharacterVirtual` handles slopes, steps and collisions.
3. **Combat runs on events.** An attack checks its hit area against targets (enemies, trees, crates, animals). Each hit
   is an event with a weight and knockback. Effects, audio and enemies all listen to the same event bus, so one sword
   hit triggers hit-stop, shake, decals, a sound and an enemy stagger, without those systems knowing about each other.
4. **Enemies run brains.** Each enemy is a small state machine (idle → notice → chase → attack → stagger → die). It is
   fed the knight's position and returns a state, which the runtime plays as animation and movement. Breaking an
   enemy's poise staggers it, and a staggered enemy can be executed.
5. **The world is seeded and streamed.**
   - The map is divided into 32 m chunks. A **Web Worker** builds each chunk from the seed plus its coordinates (height
     field and scatter lists), then sends the buffers back without copying. The heavy maths never blocks a frame.
   - The same seed always gives the same world. Each 160 m region may get a landmark and a camp on flattened ground.
   - Felled trees are remembered by ID.
6. **The look is a post chain.**
   - Materials perturb their normals with noise for a brushy surface.
   - Fog and bloom run **before** the Kuwahara filter so they get painted too. The filter smooths colour along local edge
     directions, which reads as brush strokes, then the frame is sharpened.
   - Outlines, VFX and UI run **after** it so they stay crisp.
   - The filter radius shrinks when the camera turns fast, and a mask keeps characters sharp, which prevents flicker.

## Tech used

| Piece | Tech |
|---|---|
| Rendering | three.js 0.187, `WebGPURenderer` (falls back to WebGL2) |
| Shaders and post | TSL node materials, `RenderPipeline`, a custom anisotropic Kuwahara node, bloom, RCAS sharpening |
| Physics | Jolt Physics compiled to WebAssembly (`jolt-physics`) |
| World generation | `simplex-noise` + a seeded random generator, in a Web Worker |
| Audio | Web Audio API through three.js |
| Assets | glTF / GLB, processed with glTF-Transform (decimation, LODs, meshopt, KTX2) |
| Language / build | TypeScript, Vite |

The feasibility study, risk list and milestones are in [`PLAN.md`](PLAN.md).

---

## Run

```powershell
npm install
node scripts/fetch-assets.mjs
node scripts/build-assets.mjs
npm run dev
```

Then open http://localhost:5173/.

- **Asset downloads:** `node scripts/fetch-assets.mjs` downloads the CC0 Poly Haven and Mesh2Motion files into
  `assets-src/`.
- **Audio:** `node scripts/fetch-audio.mjs && node scripts/build-audio.mjs` builds music, SFX and ambience. It needs
  ffmpeg on PATH.
- **Sketchfab packs:** before `build-assets`, download the free Sketchfab packs (glTF format) listed in
  [`CREDITS.md`](CREDITS.md) and unzip each into `assets-src/<its folder name>/`. These include
  [The Forgotten Knight](https://sketchfab.com/3d-models/the-forgotten-knight-d14eb14d83bd4e7ba7cbe443d76a10fd) and the
  [Realistic fir trees pack](https://sketchfab.com/3d-models/realistic-fir-trees-pack-lods-gameready-f58e8b6d733e4b0586e5b7db847b89e7).
- **Rebuilding assets:** `node scripts/build-assets.mjs --force` rebuilds everything, and `--only <id>` rebuilds one
  asset.

**GPU on Windows laptops:** Chrome may run WebGPU on the integrated GPU. Turn on
`chrome://flags/#force-high-performance-gpu` and restart Chrome. The HUD shows which GPU is in use.

### URL options

| Option | Effect |
|---|---|
| `?seed=N` | World seed. The side menu's **World** folder can also generate a new world live. |
| `?orbit` | Free look-dev camera |
| `?quality=off\|generalized\|anisotropic` | Kuwahara mode |
| `?dpr=N` | Pixel ratio |

## Controls

| Key | Action |
|---|---|
| Click | Capture the mouse (Esc releases it) |
| WASD / Shift / Space / Ctrl or C | Move / sprint / jump / roll |
| Left mouse | Sword string (hold for a heavy). Chops next to a tree, executes next to a staggered enemy. |
| E | Heavy (a ground pound when surrounded) |
| F | Kick, press again for a spin kick |
| Right mouse or Q | Guard. Raise it just before a blow to parry. |
| Jump / roll / sprint + attack | Plunge / thrust / dash strike |
| V | First or third person |
| T | Animate on twos |

The side menu also has **Combat FX** (camera shake, impact frames, hit-stop, blood, zoom punch, god mode) and **Audio**
(master, music, SFX, ambience, mute). Impact frames flash the screen, so turn them off if you are sensitive to flashing
light.

## Checks

- `npm run check` type-checks the project.
- `node scripts/check-world.mjs` checks world streaming: chunk seams, flat pads, determinism and that felled trees are
  remembered.
- In the browser console, `dbg.worldStats` shows the streaming numbers.

Asset credits (CC-BY 4.0 and CC0): [`CREDITS.md`](CREDITS.md).
