import * as THREE from 'three/webgpu';
import { bus } from './events';
import type { PlayerApi, PlayerHit, PlayerHitResult } from './player-api';
import type { Controller } from './controller';
import type { Avatar } from './avatar';

const MAX = 100;
const PARRY = 0.18; // s after raising the guard: a blow landing now is parried
const FRONT = -0.2; // dot(blow direction, facing) below this: the blow comes from the front (the guard covers it)
const REGEN_DELAY = 5, REGEN = 6; // s out of combat, hp/s
const RESPAWN = 3, VEIL = 0.6; // s dead before respawning; s of fade either side

export interface Player extends PlayerApi {
  /** dev: blows land (reactions, events) but take no health */
  god: boolean;
  /** every frame, real (unscaled) seconds: regen, death timer, HUD */
  update(real: number): void;
}

/**
 * The knight's health and what enemy blows do to it: rolls dodge (i-frames), a raised guard blocks blows from the
 * front (parry if raised within PARRY s), else hit reaction + knockback; at 0 hp a death clip, a fade, respawn at spawn().
 * Owns a thin DOM health bar (bottom-left) and the respawn veil.
 */
export function createPlayer(controller: Controller, avatar: Avatar, spawn: () => THREE.Vector3): Player {
  const el = (css: Partial<CSSStyleDeclaration>, parent: HTMLElement = document.body) => {
    const d = document.createElement('div');
    Object.assign(d.style, css);
    parent.appendChild(d);
    return d;
  };
  const bar = el({ position: 'fixed', left: '18px', bottom: '18px', width: '220px', height: '5px', background: 'rgba(12,10,8,.55)',
    outline: '1px solid rgba(232,228,216,.22)', outlineOffset: '2px', borderRadius: '1px', pointerEvents: 'none', zIndex: '10' });
  const ghost = el({ position: 'absolute', left: '0', top: '0', bottom: '0', width: '100%', background: 'rgba(214,176,108,.55)' }, bar);
  const fill = el({ position: 'absolute', left: '0', top: '0', bottom: '0', width: '100%', background: 'linear-gradient(90deg,#5e1612,#a3302a)' }, bar);
  const veil = el({ position: 'fixed', inset: '0', background: '#0b0a09', opacity: '0', pointerEvents: 'none', zIndex: '20' });

  let hp = MAX, shown = MAX, trail = MAX, shownTrail = MAX, alive = true, since = 99, deadT = 0, reveal = VEIL;
  const facing = new THREE.Vector3();

  const p: Player = {
    pos: controller.pos,
    god: false,
    get alive() { return alive; },
    get health() { return hp / MAX; },
    damage(h: PlayerHit): PlayerHitResult {
      if (!alive) return 'dead';
      if (controller.state === 'roll' || avatar.move === 'execute') return 'dodged'; // i-frames: rolls, and finishers stay cinematic
      facing.set(Math.sin(controller.yaw), 0, Math.cos(controller.yaw));
      if (avatar.guard >= 0 && h.dir.dot(facing) < FRONT) {
        const perfect = avatar.guard < PARRY;
        avatar.blocked(perfect);
        if (!perfect) { const k = h.heavy ? 5 : 2.5; controller.shove(h.dir.x * k, h.dir.z * k); }
        bus.emit('block', { point: h.point, perfect });
        return perfect ? 'parried' : 'blocked';
      }
      since = 0;
      if (!p.god) hp = Math.max(0, hp - h.amount);
      bus.emit('playerHurt', { amount: h.amount, health: hp / MAX, heavy: h.heavy, point: h.point });
      if (hp <= 0) {
        alive = false; deadT = 0;
        avatar.die();
        bus.emit('playerDeath', { pos: controller.pos });
        return 'dead';
      }
      avatar.hurt(h.heavy);
      const k = h.heavy ? 7 : 2.5;
      controller.shove(h.dir.x * k, h.dir.z * k);
      return 'hit';
    },
    update(real) {
      since += real;
      if (alive && hp < MAX && since > REGEN_DELAY) hp = Math.min(MAX, hp + REGEN * real);
      if (!alive) {
        deadT += real;
        veil.style.opacity = String(THREE.MathUtils.clamp((deadT - (RESPAWN - VEIL)) / VEIL, 0, 1));
        if (deadT >= RESPAWN) {
          const s = spawn();
          controller.place(s.x, s.y, s.z);
          avatar.revive();
          hp = MAX; alive = true; reveal = 0;
        }
      } else if (reveal < VEIL) {
        reveal += real;
        veil.style.opacity = String(Math.max(0, 1 - reveal / VEIL));
      }
      // the bar drops at once; a pale trail follows it down after a beat (reads how big the hit was)
      trail = trail > hp ? (since > 0.45 ? Math.max(hp, trail - 40 * real) : trail) : hp;
      if (Math.abs(shown - hp) > 0.05 || Math.abs(shownTrail - trail) > 0.05) { // touch the DOM only when it changes
        shown = hp; shownTrail = trail;
        fill.style.width = `${hp}%`;
        ghost.style.width = `${trail}%`;
      }
    },
  };
  return p;
}
