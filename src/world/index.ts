import * as THREE from 'three/webgpu';
import type { Field } from './height';
import type { Collider } from '../game/controller';
import { buildTerrain } from './terrain';
import { buildTrees } from './trees';
import { buildProps } from './props';
import { buildGrass } from './grass';
import { buildFlowers } from './flowers';
import { buildFireflies } from './fireflies';
import { planBlocks, prefetchBlocks, buildBlocks } from './blocks';

export interface WorldPart {
  update?(time: number, dt: number, camera: THREE.PerspectiveCamera): void;
  /** solid things the knight and camera collide with */
  colliders?: Collider[];
}

/**
 * One seeded patch `size` x `size` metres centred on the origin, built into its own group so a new seed can
 * replace it in place (dispose, then build again). No streaming yet.
 */
export async function buildWorld(parent: THREE.Object3D, field: Field, size = 160) {
  const root = new THREE.Group();
  root.name = `world-${field.seed}`;
  const plan = planBlocks(field, size); // landmark / camp footprints first: the forest and props keep off them
  prefetchBlocks(plan);
  const [terrain, trees] = await Promise.all([buildTerrain(root, field, size), buildTrees(root, field, size, plan.reserved)]);
  const props = await buildProps(root, field, size, [...trees.colliders, ...plan.reserved]); // props keep off the trunks
  const blocks = await buildBlocks(root, field, size, plan, [...trees.colliders, ...props.colliders]);
  const parts: WorldPart[] = [
    terrain, trees, props, blocks,
    buildGrass(root, field, size, plan.reserved),
    buildFlowers(root, field, size),
    buildFireflies(root, field, size),
  ];
  parent.add(root);
  return {
    root,
    trees,
    blocks,
    parts,
    colliders: parts.flatMap((p) => p.colliders ?? []),
    update(time: number, dt: number, camera: THREE.PerspectiveCamera) {
      for (const p of parts) p.update?.(time, dt, camera);
    },
    /** remove from the scene and free per-build GPU resources (loaded glTF textures stay cached) */
    dispose() {
      root.removeFromParent();
      root.traverse((o) => {
        if ((o as THREE.Sprite).isSprite) { (o as THREE.Sprite).material.dispose(); return; } // fireflies
        const m = o as THREE.Mesh;
        if (!m.isMesh && !(o as THREE.Points).isPoints) return;
        m.geometry?.dispose();
        for (const mat of Array.isArray(m.material) ? m.material : [m.material]) mat?.dispose();
      });
    },
  };
}

export type World = Awaited<ReturnType<typeof buildWorld>>;
