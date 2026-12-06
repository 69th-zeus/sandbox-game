import * as THREE from 'three/webgpu';

/** One renderable piece of a LOD level (e.g. bark or leaves). */
export interface LodPart { geometry: THREE.BufferGeometry; material: THREE.Material }
export interface LodLevel {
  parts: LodPart[];
  /** use this level while the instance is closer than this (m); the last level should be Infinity */
  maxDist: number;
  castShadow?: boolean;
}

const _sphere = new THREE.Sphere();
const _frustum = new THREE.Frustum();
const _vp = new THREE.Matrix4();
const _p = new THREE.Vector3();
const WHITE = new THREE.Color(1, 1, 1);

/**
 * Instanced distance LOD + per-instance frustum culling for one model variant, shared by every chunk (M6): chunks
 * add() and remove() instances, so draw calls don't grow with the number of chunks. Every level/part is an
 * InstancedMesh sized to `capacity` (doubles when full); each refresh re-buckets the visible instances by distance and
 * repacks their matrices, so far trees cost a few hundred tris.
 * ponytail: hard switch, no cross-fade; fog + Kuwahara hide the pop. Dithered fade if it shows.
 */
export class InstancedLOD {
  readonly group = new THREE.Group();
  private meshes: THREE.InstancedMesh[][] = [];
  private mats: (THREE.Matrix4 | null)[] = [];
  private cols: THREE.Color[] = [];
  /** per slot: world x, y, z, bounding radius */
  private sph = new Float32Array(0);
  private free: number[] = [];
  private lastCam = new THREE.Vector3(Infinity, 0, 0);
  private lastQuat = new THREE.Quaternion();
  private radius = 0;
  /** first re-bucket keeps every level visible (count 0 draws nothing) so pipelines compile before levels pop in */
  private warm = true;
  /** live instances */
  live = 0;

  constructor(
    name: string,
    private levels: LodLevel[],
    private colored = true,
    /** cull distance (m): past this nothing draws (hidden by fog) */
    private cullDist = 110,
    private capacity = 64,
  ) {
    this.group.name = name;
    // bounding radius of the biggest level-0 part, scaled per instance in add()
    const bs = new THREE.Sphere();
    for (const part of levels[0].parts) {
      part.geometry.computeBoundingSphere();
      bs.copy(part.geometry.boundingSphere!);
      this.radius = Math.max(this.radius, bs.center.length() + bs.radius);
    }
    this.build();
  }

  private build() {
    for (const parts of this.meshes) for (const m of parts) { m.removeFromParent(); m.dispose(); }
    this.meshes = this.levels.map((lvl, li) => lvl.parts.map((part, pi) => {
      const mesh = new THREE.InstancedMesh(part.geometry, part.material, this.capacity);
      mesh.name = `${this.group.name}.lod${li}.${pi}`;
      mesh.count = 0;
      mesh.visible = false; // empty levels skip the render list (and the shadow pass) entirely
      mesh.frustumCulled = false; // we cull per instance
      mesh.castShadow = lvl.castShadow ?? li === 0;
      mesh.receiveShadow = true;
      // static usage on purpose: in r187 a DynamicDrawUsage attribute re-uploads in full on every render call
      // (main + shadow pass) even when nothing changed; update() uploads just the used range on re-bucket instead
      if (this.colored) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
      this.group.add(mesh);
      return mesh;
    }));
    const s = new Float32Array(this.capacity * 4);
    s.set(this.sph);
    this.sph = s;
    this.lastCam.set(Infinity, 0, 0);
  }

  /** add an instance (the matrix is kept by reference); returns its slot for remove() */
  add(m: THREE.Matrix4, c: THREE.Color = WHITE) {
    let i = this.free.pop();
    if (i === undefined) {
      i = this.mats.length;
      if (i >= this.capacity) { this.capacity *= 2; this.build(); }
      this.mats.push(null);
      this.cols.push(c);
    }
    this.mats[i] = m;
    this.cols[i] = c;
    const e = m.elements;
    this.sph.set([e[12], e[13], e[14], this.radius * m.getMaxScaleOnAxis()], i * 4);
    this.live++;
    this.lastCam.set(Infinity, 0, 0); // force a re-bucket
    return i;
  }

  /** stop drawing slot i (felled tree, smashed prop, unloaded chunk); call once per add() */
  remove(i: number) {
    if (!this.mats[i]) return;
    this.mats[i] = null;
    this.free.push(i);
    this.live--;
    this.lastCam.set(Infinity, 0, 0);
  }

  /** Re-bucket when the camera moved > 1 m or turned, or instances changed; cheap enough to call every frame. */
  update(camera: THREE.Camera) {
    camera.getWorldPosition(_p);
    if (_p.distanceToSquared(this.lastCam) < 1 && camera.quaternion.angleTo(this.lastQuat) < 0.05) return;
    this.lastCam.copy(_p);
    this.lastQuat.copy(camera.quaternion);

    _vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_vp);
    const counts = this.levels.map(() => 0);
    const cull2 = this.cullDist * this.cullDist, sph = this.sph;

    for (let i = 0; i < this.mats.length; i++) {
      const m = this.mats[i];
      if (!m) continue;
      const k = i * 4, dx = sph[k] - _p.x, dy = sph[k + 1] - _p.y, dz = sph[k + 2] - _p.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > cull2) continue;
      const d = Math.sqrt(d2);
      let li = 0;
      while (li < this.levels.length - 1 && d > this.levels[li].maxDist) li++;
      // shadow casters just off-screen still matter close by: only cull those past 30 m
      if (d2 > 900 || !this.meshes[li][0].castShadow) {
        _sphere.center.set(sph[k], sph[k + 1], sph[k + 2]);
        _sphere.radius = sph[k + 3];
        if (!_frustum.intersectsSphere(_sphere)) continue;
      }
      const n = counts[li]++;
      for (const mesh of this.meshes[li]) {
        mesh.setMatrixAt(n, m);
        if (this.colored) mesh.setColorAt(n, this.cols[i]);
      }
    }
    this.meshes.forEach((parts, li) => {
      for (const mesh of parts) {
        const n = (mesh.count = counts[li]);
        mesh.visible = n > 0 || this.warm;
        if (!n) continue;
        mesh.instanceMatrix.clearUpdateRanges();
        mesh.instanceMatrix.addUpdateRange(0, n * 16);
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) {
          mesh.instanceColor.clearUpdateRanges();
          mesh.instanceColor.addUpdateRange(0, n * 3);
          mesh.instanceColor.needsUpdate = true;
        }
      }
    });
    this.warm = false;
  }

  dispose() {
    this.group.removeFromParent();
    for (const parts of this.meshes) for (const m of parts) m.dispose(); // instance buffers; geometry / material are shared
  }
}

/**
 * Per-chunk instance arrays concatenated into one instanced draw (grass, flowers, fireflies), rewritten whenever the
 * set of chunks it shows changes, nearest chunk first (early-z).
 * ponytail: full rewrite + upload per change (~2.5 MB of grass on a chunk crossing); fixed per-chunk slots if it
 * ever shows in a profile. Past `capacity` the farthest chunks are dropped.
 */
export class ChunkBuffer {
  count = 0;
  constructor(private attrs: THREE.BufferAttribute[], private setCount: (n: number) => void) {}

  fill(lists: Float32Array[][]) {
    const cap = this.attrs[0].count;
    let n = 0;
    for (const arrs of lists) {
      const k = Math.min(arrs[0].length / this.attrs[0].itemSize, cap - n);
      if (k <= 0) break;
      this.attrs.forEach((a, ai) => (a.array as Float32Array).set(arrs[ai].subarray(0, k * a.itemSize), n * a.itemSize));
      n += k;
    }
    for (const a of this.attrs) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, Math.max(1, n) * a.itemSize);
      a.needsUpdate = true;
    }
    this.setCount((this.count = n));
  }
}
