import * as THREE from 'three/webgpu';
import { uv, vec2, float, sin, mix, color, length, vec4 } from 'three/tsl';
import { bus } from '../game/events';
import type { Physics, Dyn } from '../physics/physics';
import type { Collider } from '../game/controller';
import type { Fir, TreeRef } from './trees';
import type { InstancedLOD } from './lod';
import type { N } from '../painterly/types';

const CUT = 0.42; // m above the ground where the trunk is cut
const MAX_FELLED = 6; // live toppled trunks; the oldest is removed past this (perf budget: dynamic bodies + LOD0 meshes)
const SINK = 0.12; // trees.ts plants each fir this far (x scale) below the ground

/** fresh end grain: pale wood with growth rings and a darker heart */
function endGrain() {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0 });
  const r = length(uv().sub(vec2(0.5)) as N).mul(2) as N;
  const rings = sin(r.mul(48)).mul(0.5).add(0.5).pow(3) as N;
  m.colorNode = vec4(mix(mix(color(0xd9b98a), color(0xa77b4f), rings.mul(0.45)), color(0x7a5232), float(1).sub(r).pow(6)), 1) as N;
  return m;
}

/** copy of g with every vertex under y raised to y and pulled in to radius r: the falling trunk starts at the cut
 * with the stump's cross-section (bark UVs stretch a little). Splitting by triangle centroid doesn't work here:
 * the low-poly trunk's triangles run metres up from the base. */
function raiseBelow(g: THREE.BufferGeometry, y: number, r: number) {
  const out = g.clone();
  const p = out.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    if (p.getY(i) >= y) continue;
    const d = Math.hypot(p.getX(i), p.getZ(i)), k = d > r ? r / d : 1;
    p.setXYZ(i, p.getX(i) * k, y, p.getZ(i) * k);
  }
  return out;
}

/** median distance from the y axis where g's triangle edges cross the plane y (the trunk's real radius there).
 * The trunk's own bbox / max radius near the base is the root flare and reads ~1.5x too wide at the cut. */
function radiusAt(g: THREE.BufferGeometry, y: number) {
  const p = g.getAttribute('position'), idx = g.getIndex();
  const n = idx ? idx.count : p.count, at = (k: number) => (idx ? idx.getX(k) : k);
  const rs: number[] = [];
  for (let t = 0; t < n; t += 3) for (let e = 0; e < 3; e++) {
    const a = at(t + e), b = at(t + ((e + 1) % 3));
    const ya = p.getY(a), yb = p.getY(b);
    if ((ya - y) * (yb - y) > 0 || ya === yb) continue;
    const f = (y - ya) / (yb - ya);
    rs.push(Math.hypot(p.getX(a) + (p.getX(b) - p.getX(a)) * f, p.getZ(a) + (p.getZ(b) - p.getZ(a)) * f));
  }
  if (!rs.length) return 0;
  rs.sort((u, v) => u - v);
  return rs[rs.length >> 1]; // branch wood crossing the plane sits further out and is the minority
}

interface Felled { object: THREE.Object3D; id: Dyn['id']; group: string }

/**
 * Tree felling (M4): the chopped instance disappears from its InstancedLOD, its trunk below the cut stays as a
 * stump (static collider + end-grain cap), and everything above becomes one Jolt dynamic body (convex hull of the
 * low LOD) that topples away from the swing. Bodies live in the tree's chunk group (M6): the world drops a chunk's
 * tops with drop(group) and rebuilds remembered stumps with stump().
 */
export class Felling {
  private felled: Felled[] = [];
  private mats = new Map<THREE.Material, THREE.Material>();
  private grain = endGrain();

  constructor(
    private root: THREE.Object3D,
    private ph: Physics,
    private firs: Fir[],
    private lods: InstancedLOD[],
    private dropCollider: (c: Collider) => void,
  ) {}

  /** static (non-swaying) twin of a fir material: a falling trunk must not bend in model space */
  private still(m: THREE.Material) {
    let s = this.mats.get(m);
    if (!s) {
      s = (m as THREE.MeshStandardNodeMaterial).clone();
      (s as THREE.MeshStandardNodeMaterial).positionNode = null;
      this.mats.set(m, s);
    }
    return s;
  }

  /** the stump of `t` (bark cylinder + end-grain cap, static collider in t's group); the caller removes it on unload */
  stump(t: TreeRef) {
    const { pos, q, sc, fir, cut, rCut } = this.cutOf(t);
    const stump = new THREE.Group();
    stump.position.copy(pos); stump.quaternion.copy(q);
    // base radius measured on the bark mesh at ground level (model space; the fir is sunk SINK below it)
    const rBase = Math.max(rCut, radiusAt(fir.lods[0][0].geometry, (SINK * sc.x) / sc.y) || rCut);
    const h = cut * sc.y, rr = rCut * sc.x;
    const sm = new THREE.Mesh(new THREE.CylinderGeometry(rr, rBase * sc.x, h, 12, 1, true).translate(0, h / 2, 0), this.still(fir.lods[0][0].material));
    sm.castShadow = sm.receiveShadow = true;
    const cap = new THREE.Mesh(new THREE.CircleGeometry(rr * 1.02, 20), this.grain);
    cap.rotation.x = -Math.PI / 2;
    cap.position.y = h;
    cap.receiveShadow = true;
    stump.add(sm, cap);
    this.root.add(stump);
    // collider stops just under the cut: the top starts clear of it instead of being shoved off it
    this.ph.addStatic(this.ph.cylinder(h - 0.04, rr), pos, q, t.group);
    return stump;
  }

  private cutOf(t: TreeRef) {
    const pos = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
    t.m.decompose(pos, q, sc);
    const fir = this.firs[t.vi];
    const cut = (SINK * sc.x + CUT) / sc.y; // model-space cut height
    // radius measured on the bark mesh at the cut (the trunk's bbox near the base is the root flare, ~1.5x too wide)
    const rCut = radiusAt(fir.lods[0][0].geometry, cut) || fir.trunk * 0.8;
    return { pos, q, sc, fir, cut, rCut };
  }

  /** chop `t` down; dir = horizontal direction the top should fall (unit). Returns the stump (see stump()). */
  fell(t: TreeRef, dir: THREE.Vector3) {
    t.alive = false;
    if (t.i >= 0) this.lods[t.vi].remove(t.i);
    t.i = -1;
    this.dropCollider(t.collider);
    const stump = this.stump(t);
    const { pos, q, sc, fir, cut, rCut } = this.cutOf(t);
    const S = new THREE.Matrix4().makeScale(sc.x, sc.y, sc.z);
    bus.emit('treeFall', { pos, height: t.height });

    // top: everything above the cut, scale baked in, driven by a dynamic hull
    const top = new THREE.Group();
    top.position.copy(pos); top.quaternion.copy(q);
    fir.lods[0].forEach((part, k) => {
      const g = k === 0 ? raiseBelow(part.geometry, cut, rCut) : part.geometry.clone();
      const m = new THREE.Mesh(g.applyMatrix4(S), this.still(part.material));
      m.castShadow = true; m.receiveShadow = true;
      top.add(m);
    });
    // hull from the cheap LOD2, only points above the cut, scaled. The canopy is pulled in toward the trunk:
    // the full cone has a wide base and comes to rest on its lowest branch ring at ~20 deg instead of toppling
    const pts: number[] = [];
    const SLIM = 0.3;
    for (const part of fir.lods[2]) {
      const p = part.geometry.getAttribute('position');
      for (let i = 0; i < p.count; i++) if (p.getY(i) > cut + 0.05) pts.push(p.getX(i) * sc.x * SLIM, p.getY(i) * sc.y, p.getZ(i) * sc.z * SLIM);
    }
    // a narrow trunk foot so the hull rests on the stump instead of starting at the lowest branch
    const r = fir.trunk * 0.9;
    for (let a = 0; a < 6; a++) pts.push(Math.cos(a) * r * sc.x, cut * sc.y + 0.02, Math.sin(a) * r * sc.z);
    this.root.add(top);
    const body = this.ph.addDynamic(this.ph.hull(pts, Infinity), top, { // every point: stride sampling would drop the foot ring
      mass: 220 + 45 * t.height, friction: 0.9, restitution: 0.02, angularDamping: 0.35, linearDamping: 0.05,
    }, t.group);
    // tip it about the trunk foot: Jolt spins bodies about the centre of mass, so the COM also gets the matching
    // linear velocity (w x r); spin alone kicks the foot back into the stump and the trunk skids instead of falling
    let comY = 0;
    for (let i = 1; i < pts.length; i += 3) comY += pts[i];
    comY = comY / (pts.length / 3) - cut * sc.y;
    const W = 0.8; // rad/s, gravity does the rest
    const axis = new THREE.Vector3(0, 1, 0).cross(dir).normalize();
    this.ph.velocity(body.id, dir.clone().multiplyScalar(W * comY), axis.multiplyScalar(W));

    this.felled.push({ object: top, id: body.id, group: t.group });
    if (this.felled.length > MAX_FELLED) this.drop(this.felled[0]);
    return stump;
  }

  /** remove live tops: one, a chunk group's (unload), or all (reseed) */
  drop(which?: Felled | string) {
    for (let k = this.felled.length - 1; k >= 0; k--) {
      const f = this.felled[k];
      if (which !== undefined && which !== f && which !== f.group) continue;
      this.felled.splice(k, 1);
      this.ph.remove(f.id);
      disposeObject(f.object);
    }
  }

  dispose() { this.drop(); this.mats.clear(); this.grain.dispose(); }
}

/** remove a stump or top: own geometry clones go, shared materials stay */
export function disposeObject(o: THREE.Object3D) {
  o.removeFromParent();
  o.traverse((m) => (m as THREE.Mesh).geometry?.dispose());
}
