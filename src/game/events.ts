import type * as THREE from 'three/webgpu';

/** what a blade or claw hit: picks the particles and the sound */
export type Surface = 'flesh' | 'wood' | 'metal' | 'stone' | 'bone' | 'feather';

/**
 * Gameplay -> presentation events. Gameplay code (avatar, combat, enemies, wildlife, world) emits; FX and audio
 * subscribe, so neither side imports the other. Vectors are only valid during the call: clone to keep them.
 * `weight` is 0 (light) .. 1 (heaviest finisher).
 */
export interface GameEvents {
  /** an attack's damaging window opened (whoosh) */
  swing: { by: 'player' | 'enemy'; attack: string; weight: number; pos: THREE.Vector3 };
  /** a blow landed */
  hit: { by: 'player' | 'enemy'; kind: string; point: THREE.Vector3; dir: THREE.Vector3; surface: Surface; weight: number; kill: boolean };
  /** something died (enemy, animal): blood burst, pool, death cry */
  kill: { kind: string; point: THREE.Vector3; dir: THREE.Vector3; size: number; surface: Surface };
  /** the knight blocked an attack (perfect = parry window) */
  block: { point: THREE.Vector3; perfect: boolean };
  playerHurt: { amount: number; health: number; heavy: boolean; point: THREE.Vector3 };
  playerDeath: { pos: THREE.Vector3 };
  step: { who: 'player' | 'enemy'; kind: string; pos: THREE.Vector3; run: boolean };
  jump: { pos: THREE.Vector3 };
  land: { pos: THREE.Vector3; hard: boolean };
  roll: { pos: THREE.Vector3 };
  treeFall: { pos: THREE.Vector3; height: number };
  smash: { kind: string; pos: THREE.Vector3 };
  /** an enemy noticed the knight (roar) / started an attack wind-up (telegraph) */
  enemyAlert: { kind: string; pos: THREE.Vector3 };
  enemyWindup: { kind: string; pos: THREE.Vector3; heavy: boolean };
  /** ambient creature sounds */
  creature: { kind: string; action: string; pos: THREE.Vector3 };
  /** combat music intensity: true while enemies are engaged with the knight */
  engaged: { on: boolean };
}

type Handler<K extends keyof GameEvents> = (e: GameEvents[K]) => void;
const handlers: { [K in keyof GameEvents]?: Handler<K>[] } = {};

export const bus = {
  on<K extends keyof GameEvents>(type: K, fn: Handler<K>) {
    ((handlers[type] ??= []) as Handler<K>[]).push(fn);
    return () => { const l = handlers[type] as Handler<K>[]; l.splice(l.indexOf(fn), 1); };
  },
  emit<K extends keyof GameEvents>(type: K, e: GameEvents[K]) {
    for (const fn of (handlers[type] ?? []) as Handler<K>[]) fn(e);
  },
};
