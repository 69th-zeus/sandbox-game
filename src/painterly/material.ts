import * as THREE from 'three/webgpu';
import {
  color, float, vec2, vec3, vec4, mix, mrt, positionWorld, positionView, normalViewGeometry, normalView, cameraViewMatrix, faceDirection,
  materialColor, materialEmissive, materialOpacity, packNormalToRGB, smoothstep, texture, textureSize, uv, dFdx, dFdy, log2, max,
} from 'three/tsl';
import type { N } from './types';
import { cloudShade } from '../world/wind';
import { triplanar } from './noise';

export interface PainterlyOptions {
  color: THREE.ColorRepresentation;
  /** Second hue blended in by world-space noise. Defaults to a darker, shifted `color`. */
  color2?: THREE.ColorRepresentation;
  /** 0..1 strength of the colour variation between `color` and `color2`. */
  jitter?: number;
  /** World-space frequency of the brush facets (higher = smaller strokes). */
  brushScale?: number;
  /** 0..1 normal perturbation, mimics the reel's Noise -> Voronoi -> Linear Light normal trick. */
  brushStrength?: number;
  roughness?: number;
  metalness?: number;
  /** Fresnel rim strength (the reel's white/blue edge light). */
  rim?: number;
  rimColor?: THREE.ColorRepresentation;
  emissive?: THREE.ColorRepresentation;
  emissiveIntensity?: number;
  /** 0..1 written to MRT mask.r -> selective bloom. */
  bloom?: number;
  /** 0..1 written to MRT mask.g -> smaller Kuwahara radius (hero, enemies, telegraphs). */
  crisp?: number;
  side?: THREE.Side;
  vertexColors?: boolean;
  flatShading?: boolean;
}

/**
 * The one material everything in the world uses. Painted look comes from
 * colour jitter + brushy normals here, then Kuwahara in post.
 * Wind/sway: set `.positionNode` on the returned material.
 */
export function painterlyMaterial(o: PainterlyOptions) {
  const m = new THREE.MeshStandardNodeMaterial({
    roughness: o.roughness ?? 0.85,
    metalness: o.metalness ?? 0,
    side: o.side ?? THREE.FrontSide,
    vertexColors: o.vertexColors ?? false,
    flatShading: o.flatShading ?? false,
  });

  const c1 = new THREE.Color(o.color);
  const c2 = o.color2 !== undefined
    ? new THREE.Color(o.color2)
    : c1.clone().offsetHSL(0.03, 0.05, -0.08);
  const scale = o.brushScale ?? 1.5;
  const p = positionWorld.mul(scale);
  // back faces of DoubleSide meshes (cape, petals) need the normal flipped toward the camera
  const nGeo = (o.side === THREE.DoubleSide ? normalViewGeometry.mul(faceDirection) : normalViewGeometry) as typeof normalViewGeometry;

  // colour variation: big soft patches, like loaded brush strokes (baked noise: ~10x cheaper than mx_* per pixel)
  const n: N = triplanar(p.mul(0.05)).r;
  m.colorNode = mix(color(c1), color(c2), n.mul(o.jitter ?? 0.6)).mul(cloudShade());

  // brushy normals: fbm + worley cells, linear-light style, rotated into view space
  const strength = o.brushStrength ?? 0.35;
  if (strength > 0) {
    const t: N = triplanar(p.mul(0.14));
    const perturbWorld = t.rgb.sub(0.5).mul(2).add(vec3(t.a.sub(0.5))).mul(strength);
    const perturbView = cameraViewMatrix.mul(vec4(perturbWorld, 0)).xyz;
    m.normalNode = nGeo.add(perturbView).normalize();
  }

  // emissive + fresnel rim
  const rim = o.rim ?? 0.25;
  const viewDir = positionView.normalize().negate();
  const fres = float(1).sub(nGeo.dot(viewDir).clamp(0, 1)).pow(3);
  let emissiveNode: N = rim > 0 ? color(new THREE.Color(o.rimColor ?? 0xbfd8ff)).mul(fres.mul(rim)) : vec3(0);
  if (o.emissive !== undefined) {
    emissiveNode = emissiveNode.add(color(new THREE.Color(o.emissive)).mul(o.emissiveIntensity ?? 1));
  }
  m.emissiveNode = emissiveNode;

  if ((o.bloom ?? 0) > 0 || (o.crisp ?? 0) > 0) {
    m.mrtNode = mrt({ mask: vec4(o.bloom ?? 0, o.crisp ?? 0, 0, 1) });
  }
  return m;
}

export interface PainterlyLoadedOptions {
  rim?: number;
  rimColor?: THREE.ColorRepresentation;
  /** 0..1 MRT mask.r -> selective bloom */
  bloom?: number;
  /** 0..1 MRT mask.g -> smaller Kuwahara radius (hero, enemies) */
  crisp?: number;
  /** extra emissive multiplier (glTF emissive strengths are authored for other renderers) */
  emissiveScale?: number;
  /** outline pass draws on it; defaults to false for alpha-tested cards (foliage would scribble) */
  ink?: boolean;
  /** dissolve alpha-tested cards within ~1.5 m of the lens (default true); off for the hero's cloak */
  nearFade?: boolean;
}

const COPY = [
  'name', 'color', 'map', 'normalMap', 'normalScale', 'roughness', 'metalness', 'roughnessMap', 'metalnessMap',
  'emissive', 'emissiveMap', 'emissiveIntensity', 'aoMap', 'aoMapIntensity', 'alphaMap', 'alphaTest', 'opacity',
  'transparent', 'side', 'vertexColors', 'flatShading',
] as const;

/**
 * A glTF (MeshStandardMaterial) material in the painterly look: keeps every map, multiplies in the
 * drifting cloud shade, adds the reel's fresnel rim and the MRT mask. Set `.positionNode` for wind.
 */
export function painterlyFromLoaded(src: THREE.Material, o: PainterlyLoadedOptions = {}) {
  const m = new THREE.MeshStandardNodeMaterial();
  const from = src as unknown as Record<string, unknown>, to = m as unknown as Record<string, unknown>;
  for (const k of COPY) {
    const v = from[k] as { clone?: () => unknown; isTexture?: boolean } | undefined;
    if (v !== undefined) to[k] = v && v.clone && !v.isTexture ? v.clone() : v; // own Color/Vector2, shared textures
  }
  // cloud shade must not touch alpha: the shadow pass tests map.a * colorNode.a, the main pass diffuse.a * opacity
  m.colorNode = vec4(materialColor.rgb.mul(cloudShade()), 1);
  if (m.map) {
    let a: N = (materialColor as N).a; // typed vec3, but carries map alpha at runtime
    if (m.alphaTest > 0) {
      // alpha-tested cards thin out as mips average alpha away: scale alpha up per mip level so far crowns stay solid
      const t: N = uv().mul(vec2(textureSize(texture(m.map)) as N));
      a = a.mul(max(log2(max(dFdx(t).length(), dFdy(t).length())), 0).mul(0.25).add(1));
      // cards within ~1.5 m of the lens dissolve, so the spring-arm camera never sits inside a crown or fern
      if (o.nearFade ?? true) a = a.mul(smoothstep(0.5, 1.6, positionView.z.negate()));
    }
    m.opacityNode = a.mul(materialOpacity);
  }
  const rim = o.rim ?? 0.25;
  const fres = float(1).sub(normalView.dot(positionView.normalize().negate()).clamp(0, 1)).pow(3);
  let e: N = materialEmissive.mul(o.emissiveScale ?? 1);
  if (rim > 0) e = e.add(color(new THREE.Color(o.rimColor ?? 0xbfd8ff)).mul(fres.mul(rim)));
  m.emissiveNode = e;
  const out: Record<string, N> = {};
  if ((o.bloom ?? 0) > 0 || (o.crisp ?? 0) > 0) out.mask = vec4(o.bloom ?? 0, o.crisp ?? 0, 0, 1);
  if (!(o.ink ?? !(m.alphaTest > 0))) out.normal = vec4(packNormalToRGB(normalViewGeometry), 0); // normal.a = 0: never ink
  if (Object.keys(out).length) m.mrtNode = mrt(out);
  return m;
}
