import * as THREE from 'three/webgpu';

/** One renderable piece of a LOD level (e.g. bark or leaves). */
export interface LodPart { geometry: THREE.BufferGeometry; material: THREE.Material }
export interface LodLevel {
  parts: LodPart[];
  /** use this level while the instance is closer than this (m); the last level should be Infinity */
  maxDist: number;
  castShadow?: boolean;
}

const _p = new THREE.Vector3();
const _sphere = new THREE.Sphere();
const _frustum = new THREE.Frustum();
const _vp = new THREE.Matrix4();

/**
 * Instanced distance LOD + per-instance frustum culling for one model variant.
 * Every level/part is an InstancedMesh sized for all instances; each refresh re-buckets the
 * visible instances by distance and repacks their matrices, so far trees cost a few hundred tris.
 * ponytail: hard switch, no cross-fade; fog + Kuwahara hide the pop. Dithered fade if it shows.
 */
export class InstancedLOD {
  readonly group = new THREE.Group();
  private meshes: THREE.InstancedMesh[][];
  private lastCam = new THREE.Vector3(Infinity, 0, 0);
  private lastQuat = new THREE.Quaternion();
  private radius: number;
  /** first re-bucket keeps every level visible (count 0 draws nothing) so pipelines compile before levels pop in */
  private warm = true;
  /** instances removed from the world (felled trees, smashed props) */
  private hidden = new Set<number>();

  constructor(
    name: string,
    private levels: LodLevel[],
    private matrices: THREE.Matrix4[],
    private colors?: THREE.Color[],
    /** cull distance (m): past this nothing draws (hidden by fog) */
    private cullDist = 140,
  ) {
    this.group.name = name;
    // bounding radius of the biggest level-0 part, scaled per instance at refresh time
    const bs = new THREE.Sphere();
    this.radius = 0;
    for (const part of levels[0].parts) {
      part.geometry.computeBoundingSphere();
      bs.copy(part.geometry.boundingSphere!);
      this.radius = Math.max(this.radius, bs.center.length() + bs.radius);
    }
    this.meshes = levels.map((lvl, li) => lvl.parts.map((part, pi) => {
      const mesh = new THREE.InstancedMesh(part.geometry, part.material, Math.max(1, matrices.length));
      mesh.name = `${name}.lod${li}.${pi}`;
      mesh.count = 0;
      mesh.visible = false; // empty levels skip the render list (and the shadow pass) entirely
      mesh.frustumCulled = false; // we cull per instance
      mesh.castShadow = lvl.castShadow ?? li === 0;
      mesh.receiveShadow = true;
      // static usage on purpose: in r187 a DynamicDrawUsage attribute re-uploads in full on every render call
      // (main + shadow pass) even when nothing changed; update() uploads just the used range on re-bucket instead
      if (colors) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(matrices.length * 3), 3);
      this.group.add(mesh);
      return mesh;
    }));
  }

  /** Stop drawing instance i (its index in the constructor's matrices); takes effect on the next update. */
  hide(i: number) {
    this.hidden.add(i);
    this.lastCam.set(Infinity, 0, 0); // force a re-bucket
  }

  /** Re-bucket when the camera moved > 1 m or turned; cheap enough to call every frame. */
  update(camera: THREE.Camera) {
    camera.getWorldPosition(_p);
    if (_p.distanceToSquared(this.lastCam) < 1 && camera.quaternion.angleTo(this.lastQuat) < 0.05) return;
    this.lastCam.copy(_p);
    this.lastQuat.copy(camera.quaternion);

    _vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_vp);
    const counts = this.levels.map(() => 0);
    const cull2 = this.cullDist * this.cullDist;

    for (let i = 0; i < this.matrices.length; i++) {
      if (this.hidden.has(i)) continue;
      const m = this.matrices[i];
      _sphere.center.setFromMatrixPosition(m);
      _sphere.radius = this.radius * m.getMaxScaleOnAxis();
      const d2 = _sphere.center.distanceToSquared(_p);
      if (d2 > cull2) continue;
      const d = Math.sqrt(d2);
      let li = 0;
      while (li < this.levels.length - 1 && d > this.levels[li].maxDist) li++;
      // shadow casters just off-screen still matter close by: only cull those past 30 m
      if ((d2 > 900 || !this.meshes[li][0].castShadow) && !_frustum.intersectsSphere(_sphere)) continue;
      const k = counts[li]++;
      for (const mesh of this.meshes[li]) {
        mesh.setMatrixAt(k, m);
        if (this.colors) mesh.setColorAt(k, this.colors[i]);
      }
    }
    this.meshes.forEach((parts, li) => {
      for (const mesh of parts) {
        const n = (mesh.count = counts[li]);
        mesh.visible = n > 0 || this.warm;
        if (!n) continue;
        mesh.instanceMatrix.addUpdateRange(0, n * 16);
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) {
          mesh.instanceColor.addUpdateRange(0, n * 3);
          mesh.instanceColor.needsUpdate = true;
        }
      }
    });
    this.warm = false;
  }
}
