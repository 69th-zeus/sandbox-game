# Painterly Knight

A painterly third-person knight sandbox built with three.js r187, WebGPU and TSL. See `PLAN.md` for the milestones.

## Run

```powershell
npm install
node scripts/fetch-assets.mjs
node scripts/build-assets.mjs
npm run dev
```

Then open http://localhost:5173/.

- `node scripts/fetch-assets.mjs` downloads the CC0 Poly Haven and Mesh2Motion files into `assets-src/`.
- Music, SFX and ambience: `node scripts/fetch-audio.mjs && node scripts/build-audio.mjs` (needs ffmpeg on PATH; credits in `CREDITS.md`).
- Before running `node scripts/build-assets.mjs`, download and unzip the two Sketchfab packs (glTF format, free login) into `assets-src/`:
  - [The Forgotten Knight](https://sketchfab.com/3d-models/the-forgotten-knight-d14eb14d83bd4e7ba7cbe443d76a10fd) into `assets-src/the_forgotten_knight/`
  - [Realistic fir trees pack](https://sketchfab.com/3d-models/realistic-fir-trees-pack-lods-gameready-f58e8b6d733e4b0586e5b7db847b89e7) into `assets-src/realistic_fir_trees_pack_lods_gameready/`
- The world blocks (ruins, camp, flora, dummy, creatures) use more Sketchfab downloads, listed with links in `CREDITS.md`. Unzip each one into `assets-src/<its folder name>/`. `node scripts/build-assets.mjs --force` rebuilds everything, and `--only <id>` rebuilds one asset.

URL options:
- `?orbit` gives a free look-dev camera.
- `?quality=off|generalized|anisotropic` sets the Kuwahara mode.
- `?seed=N` picks the world seed. The side menu's **World** folder can also change it live: type a seed and press *Generate world*, or press *Random seed*. The world is endless and streams in 32 m chunks. Every 160 m region may have a landmark (chapel, law ruin or graveyard) and a woodcutter's camp, each on flat ground. Each seed also picks a few flora kits. Felled trees stay felled for the session.
- `?dpr=N` sets the pixel ratio.

**GPU (Windows laptops):** Chrome runs WebGPU on the integrated GPU unless you enable `chrome://flags/#force-high-performance-gpu` and restart Chrome. The HUD shows which GPU is in use.

## Controls

- Click the view to capture the mouse.
- WASD: move. Shift: sprint. Space: jump. Ctrl or C: roll.
- Left mouse: sword string; hold it for a heavy. Next to a tree it chops instead (three chops fell it); next to a staggered enemy it executes.
- E: heavy (a ground pound when surrounded). F: kick, press again for a spin kick. Right mouse or Q: guard (raise it just before a blow to parry).
- Jump then attack: plunge. Roll then attack: thrust. Sprint then attack: dash strike.
- Enemies (troll, bear, spiders, undead) find you in the forest. The training dummy stands in front of spawn. Barrels and crates in camps break. Deer and crows can be hunted.
- Side menu > **Combat FX**: camera shake, impact frames (photosensitivity), hit-stop, blood splats, zoom punch, god mode. **Audio**: master, music, SFX, ambience, mute.
- V: first or third person.
- T: on-twos animation.
- Esc: release the mouse.

Checks: `npm run check` (types) and `node scripts/check-world.mjs` (world streaming: seams, flat pads, determinism, felled memory). In the browser console, `dbg.worldStats` shows the streaming numbers.

Asset credits: `CREDITS.md`.
