import type * as THREE from 'three/webgpu';
import {
  atan, blendOverlay, float, floor, fract, hash, luminance, mix, perspectiveDepthToViewZ, reference, saturation,
  screenCoordinate, screenSize, screenUV, smoothstep, sRGBTransferOETF, step, time, uint, unpackRGBToNormal, uv,
  vec2, vec3, vec4,
} from 'three/tsl';
import type { N } from './types';

/** 2D value noise in [0,1). `p` must stay >= 0 (float -> uint cast). `seed` re-rolls the whole field. */
export function vnoise(p: N, seed: N = 0): N {
  const i: N = floor(p);
  const f: N = fract(p);
  const u = f.mul(f).mul(f.mul(-2).add(3));
  const s = uint(seed).mul(65599);
  const h = (x: number, y: number) => hash(uint(i.x.add(x)).add(uint(i.y.add(y)).mul(4099)).add(s));
  return mix(mix(h(0, 0), h(1, 0), u.x), mix(h(0, 1), h(1, 1), u.x), u.y);
}

export interface OutlineOptions {
  /** scenePass depth texture node */
  depth: N;
  /** MRT normal texture node, encoded with packNormalToRGB(normalViewGeometry) */
  normal: N;
  camera: THREE.PerspectiveCamera;
  strength: N;
  /** line thickness in pixels */
  thickness: N;
  /** UV wobble amount in pixels (hand-drawn feel) */
  wobble: N;
  /** wobble noise steps per second (8-12 = "boiling" lines) */
  fps: N;
  /** line colour (vec3 uniform) */
  color: N;
  depthWeight: N;
  normalWeight: N;
  /** MRT mask.b: 1 = crisp VFX, never inked */
  bypass?: N;
}

const RING = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]] as const;

/** Grease-Pencil-like contours: depth + normal edges with a stepped wobble, faded into the fog. */
export function outlines(input: N, o: OutlineOptions): N {
  // the post quad has its own camera, so cameraNear/cameraFar would be wrong here (same as GTAONode)
  const near = reference('near', 'float', o.camera);
  const far = reference('far', 'float', o.camera);
  const texel = vec2(1).div(screenSize);

  // hand-drawn boil: smooth ~48 px wobble field, re-rolled o.fps times a second
  const step = floor(time.mul(o.fps));
  const wp = screenCoordinate.div(48);
  const wob = vec2(vnoise(wp, step), vnoise(wp.add(17.3), step)).sub(0.5).mul(o.wobble.mul(2));
  const c = uv().add(wob.mul(texel));
  const t = texel.mul(o.thickness);

  // 1/viewZ is linear across planes in screen space, so its Laplacian is 0 on ground and walls
  const invZ = (p: N) => perspectiveDepthToViewZ(o.depth.sample(p).r, near, far).negate().reciprocal();
  // normal.a = 0 marks "never ink" pixels (fireflies.ts writes a camera-facing normal with w = 0 inside each mote);
  // without this every mote within 20 m gets a cream ring from the normal Sobel
  const s0 = o.normal.sample(c);
  const n0 = unpackRGBToNormal(s0.rgb);
  const nrm = (p: N) => {
    const s = o.normal.sample(p);
    return mix(n0, unpackRGBToNormal(s.rgb), s.a); // a = 0 neighbour -> same as centre -> no gradient
  };

  const w0 = invZ(c);
  let lap: N = float(0);
  let gx: N = vec3(0);
  let gy: N = vec3(0);
  for (const [x, y] of RING) {
    const p = c.add(t.mul(vec2(x, y)));
    const k = x === 0 || y === 0 ? 2 : 1; // Sobel weights
    lap = lap.add(w0.sub(invZ(p)).mul(k));
    const n = nrm(p);
    if (x) gx = gx.add(n.mul(x * k));
    if (y) gy = gy.add(n.mul(y * k));
  }
  // > 0 only on the near side of a silhouette; divided by w0 = relative to distance, so far trees don't ink over
  const depthEdge = lap.max(0).div(w0.mul(12));
  const normalEdge = gx.dot(gx).add(gy.dot(gy)).sqrt().mul(s0.a.mul(0.25)); // ~ |n1 - n0| across a crease
  const edge = smoothstep(0.3, 0.8, depthEdge.mul(o.depthWeight).add(normalEdge.mul(o.normalWeight)));
  // ponytail: 20->70 m fade hardcoded to the scene fog; also skips the sky (depth 1 -> d = far = 400 m)
  const fade = smoothstep(20, 70, w0.reciprocal()).oneMinus();
  // s0.a = 0: the pixel opted out of ink (fireflies, foliage cards), depth edges included
  const ink = edge.mul(fade).mul(o.strength).mul(s0.a);
  return vec4(mix(input.rgb, o.color, o.bypass ? ink.mul(o.bypass.oneMinus()) : ink), input.a);
}

export interface GradeOptions {
  /** MRT mask texture node (.r = bloom/flowers) */
  mask: N;
  saturation: N;
  contrast: N;
  shadowTint: N;
  highlightTint: N;
  /** extra saturation kept on mask.r pixels (blue flowers stay vivid) */
  flowerBoost: N;
}

// ponytail: fixed split-tone strength; make it a uniform if the tint colour pickers aren't enough
const TONE = 0.15;

/** Input is display-referred sRGB (after renderOutput). Pure per-pixel. */
export function grade(input: N, o: GradeOptions): N {
  const m = o.mask.r.saturate(); // flowers / sparks
  let c: N = saturation(input.rgb, o.saturation.mul(mix(1, o.flowerBoost, m)));
  c = c.sub(0.5).mul(o.contrast).add(0.5);
  const lum = luminance(c);
  const tone = m.oneMinus().mul(TONE); // keep the flowers' blue pure
  // tints are linear uniforms (color(hex)); back to sRGB so they match the hex picked
  c = mix(c, sRGBTransferOETF(o.shadowTint) as N, smoothstep(0, 0.5, lum).oneMinus().mul(tone));
  c = mix(c, sRGBTransferOETF(o.highlightTint) as N, smoothstep(0.5, 1, lum).mul(tone));
  return vec4(c.saturate(), input.a);
}

export interface PaperOptions {
  strength: N;
  grain: N;
  vignette: N;
}

function fbm(p: N, octaves: number): N {
  let s: N = float(0);
  let a = 0.5, norm = 0;
  for (let i = 0; i < octaves; i++) {
    s = s.add(vnoise(p.mul(2 ** i)).mul(a));
    norm += a;
    a *= 0.5;
  }
  return s.div(norm);
}

/** Procedural paper (overlay) + film grain + vignette. Pure per-pixel. */
export function paper(input: N, o: PaperOptions): N {
  const p = screenUV.mul(screenSize.div(screenSize.y)); // aspect-correct, 1 unit = screen height
  const blotch = fbm(p.mul(5), 3); // soft watercolour mottling
  const tooth = fbm(p.mul(240), 2); // fine paper tooth (~4 px at 1080p)
  const fibre = smoothstep(0.65, 0.9, vnoise(vec2(p.x.mul(12), p.y.add(p.x.mul(0.3)).mul(400)))); // thin tilted streaks
  const h = blotch.sub(0.5).mul(0.6).add(tooth.sub(0.5).mul(0.8)).add(fibre.mul(0.25)).add(0.5);
  let c: N = mix(input.rgb, blendOverlay(input.rgb, vec3(h)), o.strength);

  const frame = uint(floor(time.mul(24))); // grain re-rolled at 24 fps
  const g = hash(uint(screenCoordinate.x).add(uint(screenCoordinate.y).mul(4099)).add(frame.mul(65599)));
  c = c.add(g.sub(0.5).mul(o.grain));

  const d = screenUV.sub(0.5).length().mul(Math.SQRT2); // 0 centre, 1 corner
  return vec4(c.mul(d.mul(d).mul(o.vignette).oneMinus()), input.a);
}

export interface ImpactOptions {
  /** 0..1 two-tone impact frame */
  impact: N;
  /** 0..1 radial speed lines; lower values also retreat them outward */
  speedLines: N;
  /** vec2 focus in screenUV (y down) */
  center: N;
  /** frame look: 0 ink on cream, 1 negative (cream on ink), 2 crimson on bone */
  style?: N;
}

const LINES = 96; // angular cells round the focus

/**
 * Comic juice for heavy hits, crisp (after Kuwahara). Input is display-referred. With impact and speedLines at 0
 * it returns the input unchanged. Pure per-pixel, ALU only.
 * ponytail: always evaluated (~40 ALU ops/px, no taps); gate with If() if it ever shows in the GPU timings.
 */
export function impactFrame(input: N, o: ImpactOptions): N {
  const ink = vec3(0.07, 0.06, 0.06), wash = vec3(0.95, 0.93, 0.87); // display-space ink and paper cream
  // style: 1 swaps ink and wash (negative frame), 2 swaps the ink for dried-blood crimson
  const s: N = o.style ?? float(0);
  const neg = step(0.5, s).mul(step(s, 1.5)), red = step(1.5, s);
  const inkC = mix(ink, vec3(0.36, 0.03, 0.025), red);
  const lo = mix(inkC, wash, neg), hi = mix(wash, inkC, neg); // dark-side and light-side tones of the frame
  // impact frame: manga two-tone, `lo` where the frame is dark (knight, trunks, shadow), `hi` elsewhere
  const tone = luminance(input.rgb).sub(0.33).mul(16).clamp(0, 1);
  let c: N = mix(input.rgb, mix(lo, hi, tone), o.impact);

  // speed lines: random-width wedges converging on the hit, re-rolled at 30 fps; the centre stays clear
  // 1 unit = screen height; the 1e-5 nudge keeps atan2(0, 0) (undefined, maybe NaN) off the exact focus pixel
  const p = screenUV.sub(o.center).mul(vec2(screenSize.x.div(screenSize.y), 1)).add(vec2(1e-5, 0));
  const r = p.length();
  const a = atan(p.y, p.x).mul(LINES / (2 * Math.PI)).add(LINES / 2); // 0..LINES round the focus
  const roll = uint(floor(time.mul(30))).mul(7919);
  const h1 = hash(uint(floor(a)).add(roll));
  const h2 = hash(uint(floor(a)).add(roll).add(104729));
  const halfW = h1.mul(h1).mul(h1).mul(0.35); // in cells: mostly hairlines, a few bold strokes
  const pxPerCell = r.mul(screenSize.y).mul((2 * Math.PI) / LINES);
  const line = halfW.sub(fract(a).sub(0.5).abs()).mul(pxPerCell).clamp(0, 1).mul(step(0.25, h1)); // 1 px soft edge
  const r0 = h2.mul(0.3).add(0.22).add(o.speedLines.oneMinus().mul(0.45)); // per-line start radius, retreats as it fades
  const alpha = line.mul(r.sub(r0).div(0.15).clamp(0, 1)).mul(o.speedLines).mul(0.9);
  c = mix(c, mix(wash, lo, o.impact), alpha); // cream streaks over colour, dark-side streaks over the impact frame
  return vec4(c, input.a);
}

export interface PulseOptions {
  /** 0..1 ragged dark-red screen edge (player hurt, kills) */
  hurt: N;
  /** 0..1 desaturation */
  desat: N;
}

/**
 * Hurt / kill pulse, crisp (after Kuwahara), display-referred. Returns the input unchanged at 0, 0.
 * ponytail: always evaluated (one value noise + ~20 ALU/px); gate with If() if it ever shows in the GPU timings.
 */
export function bloodPulse(input: N, o: PulseOptions): N {
  let c: N = mix(input.rgb, vec3(luminance(input.rgb)), o.desat);
  const p = screenUV.mul(screenSize.div(screenSize.y)); // aspect-correct, 1 unit = screen height
  const d = screenUV.sub(0.5).length().mul(Math.SQRT2); // 0 centre, 1 corner
  const ragged = d.add(vnoise(p.mul(5).add(3)).sub(0.5).mul(0.3)); // painterly, uneven edge
  const edge = smoothstep(0.5, 1.05, ragged).mul(o.hurt);
  // darken toward clotted red rather than tint pink: multiply, then a little deep-red lift
  c = mix(c, c.mul(vec3(0.5, 0.06, 0.05)).add(vec3(0.1, 0, 0)), edge);
  return vec4(c, input.a);
}
