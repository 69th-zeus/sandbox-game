import type * as THREE from 'three/webgpu';
import type { Field } from './height';
import type { Collider } from '../game/controller';
import { buildTerrain } from './terrain';
import { buildTrees } from './trees';
import { buildProps } from './props';
import { buildGrass } from './grass';
import { buildFlowers } from './flowers';
import { buildFireflies } from './fireflies';

export interface WorldPart {
  update?(time: number, dt: number, camera: THREE.PerspectiveCamera): void;
  /** solid things the knight and camera collide with */
  colliders?: Collider[];
}

/** One fixed, seeded patch `size` x `size` metres centred on the origin. No streaming yet. */
export async function buildWorld(scene: THREE.Scene, field: Field, size = 160) {
  const [terrain, trees] = await Promise.all([buildTerrain(scene, field, size), buildTrees(scene, field, size)]);
  const props = await buildProps(scene, field, size, trees.colliders); // props keep off the trunks
  const parts: WorldPart[] = [
    terrain, trees, props,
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
