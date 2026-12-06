import type * as THREE from 'three/webgpu';
import type { Field } from './height';
import type { Collider } from '../game/controller';
import { buildTerrain } from './terrain';
import { buildTrees } from './trees';
import { buildGrass } from './grass';
import { buildFlowers } from './flowers';
import { buildFireflies } from './fireflies';

export interface WorldPart {
  update?(time: number, dt: number, camera: THREE.PerspectiveCamera): void;
  /** solid things the knight and camera collide with */
  colliders?: Collider[];
}

/** M1: one fixed, seeded patch `size` x `size` metres centred on the origin. No streaming yet. */
export function buildWorld(scene: THREE.Scene, field: Field, size = 160) {
  const parts: WorldPart[] = [
    buildTerrain(scene, field, size),
    buildTrees(scene, field, size),
    buildGrass(scene, field, size),
    buildFlowers(scene, field, size),
    buildFireflies(scene, field, size),
  ];
  return {
    colliders: parts.flatMap((p) => p.colliders ?? []),
    update(time: number, dt: number, camera: THREE.PerspectiveCamera) {
      for (const p of parts) p.update?.(time, dt, camera);
    },
  };
}
