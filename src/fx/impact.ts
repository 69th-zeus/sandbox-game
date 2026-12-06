import * as THREE from 'three/webgpu';

const FRAME_S = 0.045; // impact frame: 2-3 frames
const MAX_FRAMES_PER_S = 3; // photosensitivity cap (WCAG 2.3.1 general flash threshold)

export interface ImpactParams {
  impact: { value: number };
  speedLines: { value: number };
  impactCenter: { value: THREE.Vector2 };
  /** frame look: 0 ink on cream, 1 negative (cream on ink), 2 crimson on bone (finish.ts impactFrame) */
  impactStyle?: { value: number };
}

/** Drives the pipeline's impact-frame / speed-line uniforms (createPipeline params). */
export class ImpactFX {
  /** accessibility toggle: off = no impact frames and no speed lines */
  enabled = true;
  private t = 0;
  private frameLeft = 0;
  private linesLeft = 0;
  private linesDur = 1;
  private linesPeak = 0;
  private recent = new Array<number>(MAX_FRAMES_PER_S).fill(-Infinity); // start times of the last impact frames, oldest first
  private v = new THREE.Vector3();

  constructor(private params: ImpactParams, private camera: THREE.Camera) {}

  /**
   * heavy -> impact frame + speed lines; light -> brief speed lines only.
   * @param style frame look (see ImpactParams.impactStyle), latched when the frame starts
   * @param lines speed-line peak override 0..1 (0 = none); default 1 heavy / 0.55 light
   * @param linesDur speed-line fade time override, s
   * @returns whether an impact frame actually started (false when off or held back by the 3 flashes/s cap)
   */
  hit(worldPos: THREE.Vector3, heavy: boolean, style = 0, lines?: number, linesDur?: number): boolean {
    if (!this.enabled) return false;
    const v = this.v.copy(worldPos).project(this.camera);
    // screenUV convention (y down); behind the camera -> screen centre
    if (v.z > 1) this.params.impactCenter.value.set(0.5, 0.5);
    else this.params.impactCenter.value.set(THREE.MathUtils.clamp(v.x * 0.5 + 0.5, 0, 1), THREE.MathUtils.clamp(0.5 - v.y * 0.5, 0, 1));

    const peak = lines ?? (heavy ? 1 : 0.55);
    if (peak > 0) {
      this.linesPeak = Math.max(peak, this.params.speedLines.value);
      this.linesLeft = this.linesDur = linesDur ?? (heavy ? 0.18 : 0.12);
    }
    if (heavy && this.t - this.recent[0] >= 1) {
      this.recent.shift();
      this.recent.push(this.t);
      this.frameLeft = FRAME_S;
      if (this.params.impactStyle) this.params.impactStyle.value = style;
      return true;
    }
    return false;
  }

  /** Animates the uniforms back to 0. Pass real (unscaled) dt: hitstop dt = 0 would hold the frame. */
  update(dt: number): void {
    this.t += dt;
    const on = this.enabled ? 1 : 0;
    // write before decrementing, so a hit always shows at least one frame even at low fps
    this.params.impact.value = this.frameLeft > 0 ? on : 0;
    this.params.speedLines.value = on * this.linesPeak * (this.linesLeft / this.linesDur);
    this.frameLeft = Math.max(0, this.frameLeft - dt);
    this.linesLeft = Math.max(0, this.linesLeft - dt);
  }
}

/** Dev check (throws on failure): flash cap, frame length, hit-point projection. */
export function impactSelfCheck(): void {
  const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(`impactSelfCheck: ${msg}`); };
  const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 100); // at the origin looking down -z
  cam.updateMatrixWorld();
  const p = { impact: { value: 0 }, speedLines: { value: 0 }, impactCenter: { value: new THREE.Vector2() } };
  const fx = new ImpactFX(p, cam);
  fx.hit(new THREE.Vector3(0, 0, -5), true);
  assert(p.impactCenter.value.distanceTo(new THREE.Vector2(0.5, 0.5)) < 1e-6, 'centre hit -> (0.5, 0.5)');
  fx.hit(new THREE.Vector3(1, 1, -5), false);
  assert(p.impactCenter.value.x > 0.5 && p.impactCenter.value.y < 0.5, 'up-right -> x > 0.5, y < 0.5 (screenUV y down)');
  fx.hit(new THREE.Vector3(0, 0, 5), false);
  assert(p.impactCenter.value.x === 0.5 && p.impactCenter.value.y === 0.5, 'behind camera -> centre');

  // a heavy hit every 4 frames for 2 s at 60 fps: at most 3 flashes in any 1 s window, each 2-3 frames long
  const fresh = new ImpactFX(p, cam);
  const starts: number[] = [];
  let run = 0, prev = 0;
  for (let f = 0; f < 120; f++) {
    if (f % 4 === 0) fresh.hit(new THREE.Vector3(0, 0, -5), true);
    fresh.update(1 / 60);
    if (p.impact.value && !prev) starts.push(f);
    if (p.impact.value) run++; else if (prev) { assert(run >= 2 && run <= 3, `flash lasts 2-3 frames (${run})`); run = 0; }
    prev = p.impact.value;
  }
  for (let i = 3; i < starts.length; i++) assert(starts[i] - starts[i - 3] >= 60, 'max 3 flashes per second');
  assert(starts.length >= 4, 'flashes resume after the cap window');
  assert(p.speedLines.value > 0, 'speed lines still run while flashes are capped');
}
