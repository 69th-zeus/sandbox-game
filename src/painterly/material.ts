import * as THREE from 'three/webgpu';
import {
  color, float, vec3, vec4, mix, mrt, positionWorld, positionView, normalViewGeometry,
  cameraViewMatrix, faceDirection, mx_fractal_noise_vec3, mx_fractal_noise_float, mx_worley_noise_float,
} from 'three/tsl';
import type { N } from './types';
import { cloudShade } from '../world/wind';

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

  // colour variation: big soft patches, like loaded brush strokes
  const n = mx_fractal_noise_float(p.mul(0.35), 2, 2, 0.5).mul(0.5).add(0.5).clamp(0, 1);
  m.colorNode = mix(color(c1), color(c2), n.mul(o.jitter ?? 0.6)).mul(cloudShade());

  // brushy normals: fractal noise + worley cells, linear-light style, rotated into view space
  const strength = o.brushStrength ?? 0.35;
  if (strength > 0) {
    const nv = mx_fractal_noise_vec3(p, 2, 2, 0.5);
    const w = mx_worley_noise_float(p.mul(1.7)).sub(0.5);
    const perturbWorld = nv.add(vec3(w)).mul(strength);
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
