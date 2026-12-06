import type * as THREE from 'three/webgpu';

/** An enemy blow aimed at the knight. */
export interface PlayerHit {
  amount: number;
  /** horizontal unit vector from the attacker toward the knight (knockback / block direction) */
  dir: THREE.Vector3;
  heavy: boolean;
  /** world contact point (blood / sparks) */
  point: THREE.Vector3;
}
export type PlayerHitResult = 'hit' | 'blocked' | 'parried' | 'dodged' | 'dead';

/** What enemies may know about and do to the knight (implemented by the avatar / controller side). */
export interface PlayerApi {
  /** feet, world; live reference */
  readonly pos: THREE.Vector3;
  readonly alive: boolean;
  /** 0..1 */
  readonly health: number;
  damage(h: PlayerHit): PlayerHitResult;
}
