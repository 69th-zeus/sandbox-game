/**
 * Keyboard + pointer-lock mouse. Held keys are polled each sim step; one-shot actions
 * (jump, roll, camera toggle) are latched until consumed so a tap between steps is never lost.
 */
export interface Input {
  /** -1..1 strafe (A/D) and forward (W/S) */
  moveX: number;
  moveY: number;
  sprint: boolean;
  /** accumulated mouse delta in px since the last take() */
  takeLook(): { dx: number; dy: number };
  /** true once per press */
  take(action: Action): boolean;
  locked(): boolean;
}

export type Action = 'jump' | 'roll' | 'toggleView' | 'toggleTwos' | 'attack';

const ACTION_KEYS: Record<string, Action> = {
  Space: 'jump', ControlLeft: 'roll', KeyC: 'roll', KeyV: 'toggleView', KeyT: 'toggleTwos',
};

export function createInput(canvas: HTMLElement): Input {
  const held = new Set<string>();
  const latched = new Set<Action>();
  let dx = 0, dy = 0;

  addEventListener('keydown', (e) => {
    if (e.repeat) return;
    held.add(e.code);
    const a = ACTION_KEYS[e.code];
    if (a) { latched.add(a); e.preventDefault(); }
  });
  addEventListener('keyup', (e) => held.delete(e.code));
  addEventListener('blur', () => held.clear());

  canvas.addEventListener('mousedown', (e) => {
    if (document.pointerLockElement !== canvas) {
      // unadjustedMovement = raw mouse (no OS acceleration); not every browser supports it
      (canvas.requestPointerLock as (o?: object) => Promise<void>)({ unadjustedMovement: true })
        ?.catch?.(() => (canvas.requestPointerLock() as unknown as Promise<void> | undefined)?.catch?.(() => {})); // relock within ~1 s of Esc (or in an iframe) rejects; next click retries
      return;
    }
    if (e.button === 0) latched.add('attack');
  });
  addEventListener('mousemove', (e) => {
    if (document.pointerLockElement !== canvas) return;
    dx += e.movementX;
    dy += e.movementY;
  });

  const axis = (neg: string, pos: string) => (held.has(pos) ? 1 : 0) - (held.has(neg) ? 1 : 0);
  return {
    get moveX() { return axis('KeyA', 'KeyD'); },
    get moveY() { return axis('KeyS', 'KeyW'); },
    get sprint() { return held.has('ShiftLeft') || held.has('ShiftRight'); },
    takeLook() { const r = { dx, dy }; dx = dy = 0; return r; },
    take(a) { return latched.delete(a); },
    locked: () => document.pointerLockElement === canvas,
  };
}
