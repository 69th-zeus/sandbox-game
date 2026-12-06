# Painterly Knight — project rules

- three.js is pinned to **0.187.0** with **WebGPURenderer + TSL**. Import from `three/webgpu`, `three/tsl`, `three/addons/...`.
- Only use APIs that exist in `node_modules/three`. Before using a TSL function or addon, grep `node_modules/three/src/nodes` or `node_modules/three/examples/jsm/tsl` for it.
- Never use `EffectComposer`, `ShaderMaterial`, `RawShaderMaterial`, `onBeforeCompile`, or `PostProcessing` (renamed `RenderPipeline` in r183). They don't work with WebGPURenderer.
- No compute shaders until v0.2 (keeps the WebGL2 fallback working).
- Post order rule: things that should look painted (fog, bloom) go before Kuwahara; things that must stay crisp (outlines, VFX, UI) go after.
- Plan and milestones live in `PLAN.md`. `npm run check` must pass before committing.
