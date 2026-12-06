/**
 * Keyboard + pointer-lock mouse. Held keys are polled each sim step; one-shot actions
 * (jump, roll, attacks, camera toggle) are latched until consumed so a tap between steps is never lost.
 * LMB light | hold LMB 0.35 s heavy (follows the light) | E / MMB heavy | F kick | RMB (or Q) guard.
 */
export interface Input {
  /** -1..1 strafe (A/D) and forward (W/S) */
  moveX: number;
  moveY: number;
  sprint: boolean;
  /** guard held (RMB or Q) */
  readonly block: boolean;
  /** accumulated mouse delta in px since the last take() */
  takeLook(): { dx: number; dy: number };
  /** true once per press */
  take(action: Action): boolean;
  locked(): boolean;
  /** test hooks, no pointer lock needed: latch an action ('block' = a 0.6 s guard), hold a control, drive the move axes */
  press(a: Action | 'block'): void;
  hold(c: 'block' | 'sprint' | 'attack', on: boolean): void;
  move(x: number, y: number): void;
}

export type Action = 'jump' | 'roll' | 'toggleView' | 'toggleTwos' | 'attack' | 'heavy' | 'kick';

const ACTION_KEYS: Record<string, Action> = {
  Space: 'jump', ControlLeft: 'roll', KeyC: 'roll', KeyV: 'toggleView', KeyT: 'toggleTwos', KeyE: 'heavy', KeyF: 'kick',
};
const HOLD_HEAVY = 350; // ms LMB held: a heavy follows the light (the light already went out on press: no input lag)

export function createInput(canvas: HTMLElement): Input {
  const held = new Set<string>();
  const latched = new Set<Action>();
  let dx = 0, dy = 0, vx = 0, vy = 0;
  let lmb = false, lmbT = 0, heavyFired = false;
  const lmbDown = () => { latched.add('attack'); lmb = true; lmbT = performance.now(); heavyFired = false; };

  addEventListener('keydown', (e) => {
    if (e.repeat) return;
    held.add(e.code);
    const a = ACTION_KEYS[e.code];
    if (a) { latched.add(a); e.preventDefault(); }
  });
  addEventListener('keyup', (e) => held.delete(e.code));
  addEventListener('blur', () => { held.clear(); lmb = false; });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('mousedown', (e) => {
    if (document.pointerLockElement !== canvas) {
      // unadjustedMovement = raw mouse (no OS acceleration); not every browser supports it
      (canvas.requestPointerLock as (o?: object) => Promise<void>)({ unadjustedMovement: true })
        ?.catch?.(() => (canvas.requestPointerLock() as unknown as Promise<void> | undefined)?.catch?.(() => {})); // relock within ~1 s of Esc (or in an iframe) rejects; next click retries
      return;
    }
    if (e.button === 0) lmbDown();
    else if (e.button === 1) { latched.add('heavy'); e.preventDefault(); }
    else if (e.button === 2) held.add('Mouse2');
  });
  addEventListener('mouseup', (e) => {
    if (e.button === 0) lmb = false;
    else if (e.button === 2) held.delete('Mouse2');
  });
  addEventListener('mousemove', (e) => {
    if (document.pointerLockElement !== canvas) return;
    dx += e.movementX;
    dy += e.movementY;
  });

  const axis = (neg: string, pos: string) => (held.has(pos) ? 1 : 0) - (held.has(neg) ? 1 : 0);
  return {
    get moveX() { return vx || axis('KeyA', 'KeyD'); },
    get moveY() { return vy || axis('KeyS', 'KeyW'); },
    get sprint() { return held.has('ShiftLeft') || held.has('ShiftRight'); },
    get block() { return held.has('Mouse2') || held.has('KeyQ'); },
    takeLook() { const r = { dx, dy }; dx = dy = 0; return r; },
    take(a) {
      if (a === 'heavy' && lmb && !heavyFired && performance.now() - lmbT >= HOLD_HEAVY) { heavyFired = true; return true; }
      return latched.delete(a);
    },
    locked: () => document.pointerLockElement === canvas,
    press(a) {
      if (a === 'block') { held.add('Mouse2'); setTimeout(() => held.delete('Mouse2'), 600); }
      else latched.add(a);
    },
    hold(c, on) {
      if (c === 'attack') { if (on) lmbDown(); else lmb = false; return; }
      const code = c === 'block' ? 'Mouse2' : 'ShiftLeft';
      if (on) held.add(code); else held.delete(code);
    },
    move(x, y) { vx = x; vy = y; },
  };
}
