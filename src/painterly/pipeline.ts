import * as THREE from 'three/webgpu';
import { pass, mrt, output, mix, vec2, vec4, uniform, color, packNormalToRGB, normalViewGeometry, renderOutput, rtt } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { sharpen } from 'three/addons/tsl/display/SharpenNode.js';
import { chromaticAberration } from 'three/addons/tsl/display/ChromaticAberrationNode.js';
import { kuwahara } from './kuwahara';
import type { N } from './types';
import { outlines, grade, paper, impactFrame, bloodPulse } from './finish';

export type Quality = 'off' | 'generalized' | 'anisotropic';

const named = (n: N, name: string): N => Object.assign(n, { name });

/**
 * Reel chain: Lens Distortion -> Glare -> Kuwahara -> Diamond Sharpen.
 * Ours: scene(MRT) -> bloom -> Kuwahara @scale -> RCAS -> outlines -> CA -> tonemap -> grade -> hurt pulse -> impact/speed lines -> paper.
 * Painted things before Kuwahara, crisp things after it: VFX (mask.b) keep the unpainted colour and get no ink.
 */
export function createPipeline(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
  const P = {
    quality: 'anisotropic' as Quality,
    scale: 0.5,
    radius: uniform(6),
    crispRadius: uniform(2),
    camSpeed: uniform(0),
    camSpeedFalloff: uniform(0.6),
    sharpness: uniform(12),
    alpha: uniform(4),
    sharpen: uniform(0.6),
    bloomStrength: uniform(0.9),
    bloomRadius: uniform(0.7),
    bloomThreshold: uniform(0.1),
    /** share of the whole frame fed to bloom (the reel's Glare on everything), on top of the flower mask */
    bloomAll: uniform(0.2),
    outlineStrength: uniform(0.4),
    outlineThickness: uniform(1.2),
    outlineWobble: uniform(1.5),
    outlineFps: uniform(10),
    outlineColor: uniform(color(0xf3efe2)),
    outlineDepthWeight: uniform(25),
    outlineNormalWeight: uniform(0.2),
    ca: uniform(0.15), // 0.3 fringed every foliage/sky edge orange-blue
    saturation: uniform(1.2),
    contrast: uniform(1.05),
    shadowTint: uniform(color(0x35523f)),
    highlightTint: uniform(color(0xfff3dc)),
    flowerBoost: uniform(1.4),
    paperStrength: uniform(0.1),
    grain: uniform(0.04),
    vignette: uniform(0.25),
    /** 0..1 comic impact frame (two-tone ink over a pale wash); driven by fx/impact.ts */
    impact: uniform(0),
    /** 0..1 radial speed lines converging on impactCenter */
    speedLines: uniform(0),
    /** projected hit point in screenUV (y down) */
    impactCenter: uniform(new THREE.Vector2(0.5, 0.5)),
    /** impact frame look: 0 ink on cream, 1 negative, 2 crimson; driven by fx/impact.ts */
    impactStyle: uniform(0),
    /** 0..1 ragged dark-red screen edge (player hurt, kills); driven by fx/fx.ts */
    hurt: uniform(0),
    /** 0..1 desaturation pulse; driven by fx/fx.ts */
    desat: uniform(0),
  };

  const scenePass = pass(scene, camera);
  scenePass.setMRT(mrt({
    output,
    normal: packNormalToRGB(normalViewGeometry),
    mask: vec4(0, 0, 0, 1), // r = bloom, g = crisp, b = bypass (VFX skip Kuwahara + ink); materials override via mrtNode
  })
    // additive VFX (fireflies) must not overwrite normals/mask behind them
    .setBlendMode('normal', new THREE.BlendMode(THREE.MaterialBlending))
    .setBlendMode('mask', new THREE.BlendMode(THREE.MaterialBlending)));
  // normal + mask only need 8 bits: halves their bandwidth (the iGPU is fill/bandwidth bound)
  scenePass.getTexture('normal').type = THREE.UnsignedByteType;
  scenePass.getTexture('mask').type = THREE.UnsignedByteType;
  scenePass.name = 'Scene (MRT)';
  const col = scenePass.getTextureNode('output');
  const nrm = scenePass.getTextureNode('normal');
  const msk = scenePass.getTextureNode('mask');
  const dep = scenePass.getTextureNode('depth');

  const bloomPass = bloom(col.mul(msk.r.add(P.bloomAll)), P.bloomStrength, P.bloomRadius, P.bloomThreshold);

  const pipeline = new THREE.RenderPipeline(renderer);
  pipeline.outputColorTransform = false;

  function build() {
    const pre: N = col.add(bloomPass);
    let c: N = pre;
    if (P.quality !== 'off') {
      c = kuwahara(pre, {
        mode: P.quality,
        resolutionScale: P.scale,
        radius: P.radius,
        crispRadius: P.crispRadius,
        camSpeed: P.camSpeed,
        camSpeedFalloff: P.camSpeedFalloff,
        sharpness: P.sharpness,
        alpha: P.alpha,
        mask: msk,
      });
      // ponytail: VFX bypass by mask, not a separate FX pass: keeps depth occlusion and bloom; the half-res paint can
      // still smear a soft halo of trail colour just outside it. Own pass composited after outlines if that shows.
      c = mix(c, pre, msk.b);
    }
    // tone map before RCAS (its limiter assumes 0..1); lines + CA then live in display space
    c = renderOutput(c);
    // named RTTs so the Inspector's Performance tab reads as passes, not a stack of "RTT" (names become WGSL identifiers: no spaces)
    if (P.quality !== 'off') c = sharpen(named(rtt(c), 'tonemapped'), P.sharpen);
    c = outlines(c, {
      depth: dep, normal: nrm, camera,
      strength: P.outlineStrength, thickness: P.outlineThickness, wobble: P.outlineWobble,
      fps: P.outlineFps, color: P.outlineColor,
      depthWeight: P.outlineDepthWeight, normalWeight: P.outlineNormalWeight, bypass: msk.b,
    });
    c = (chromaticAberration as N)(named(rtt(c), 'sharpenedOutlined'), P.ca, vec2(0.5, 0.5), 1.1); // r187: null centre crashes despite the docs
    c = grade(c, {
      mask: msk, saturation: P.saturation, contrast: P.contrast,
      shadowTint: P.shadowTint, highlightTint: P.highlightTint, flowerBoost: P.flowerBoost,
    });
    // crisp UI-ish pulses and comic juice after Kuwahara, under the paper so grain and tooth still sit on top
    c = bloodPulse(c, { hurt: P.hurt, desat: P.desat });
    c = impactFrame(c, { impact: P.impact, speedLines: P.speedLines, center: P.impactCenter, style: P.impactStyle });
    c = paper(c, { strength: P.paperStrength, grain: P.grain, vignette: P.vignette });
    pipeline.outputNode = c;
    pipeline.needsUpdate = true;
  }
  build();

  return { pipeline, params: P, rebuild: build };
}
