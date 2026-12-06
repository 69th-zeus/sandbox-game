// Pure helpers for the audio engine (no WebAudio here, so the self-check runs anywhere):
//   node -e "import('./src/audio/pick.ts').then((m) => m.audioSelfCheck())"   or in the browser: dbg.audioSelfCheck()

/**
 * Shuffle bag over n variants: every variant once per round, never the same one twice in a row (also across
 * rounds). Spreads takes more evenly than plain no-repeat random, so 10 hits in a row use 10 different takes.
 */
export function bag(n: number, rnd: () => number = Math.random): () => number {
  let q: number[] = [];
  let last = -1;
  return () => {
    if (!q.length) {
      q = Array.from({ length: n }, (_, i) => i);
      for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [q[i], q[j]] = [q[j], q[i]]; }
      if (n > 1 && q[n - 1] === last) [q[0], q[n - 1]] = [q[n - 1], q[0]]; // pop() takes from the end
    }
    return (last = q.pop()!);
  };
}

/**
 * Per-bank voice cap + retrigger cooldown. Returns false to drop the sound (same bank fired within `cooldown` s);
 * when `max` voices are still sounding, the oldest is stopped to make room (new hits matter more than old tails).
 * `now` is the scheduled start time, so delayed layers count where they will actually play.
 */
export function limiter(max: number, cooldown: number) {
  const voices: { start: number; end: number; stop: () => void }[] = [];
  return (now: number, dur: number, stop: () => void): boolean => {
    // against every scheduled voice, both ways: a delayed layer queued for later must not block an earlier play
    if (voices.some((v) => Math.abs(v.start - now) < cooldown)) return false;
    for (let i = voices.length - 1; i >= 0; i--) if (voices[i].end <= now) voices.splice(i, 1);
    if (voices.length >= max) voices.shift()!.stop();
    voices.push({ start: now, end: now + dur, stop });
    return true;
  };
}

/** Throws on failure. */
export function audioSelfCheck(): void {
  const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(`audioSelfCheck: ${msg}`); };
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

  for (const n of [1, 2, 3, 5, 10]) {
    const next = bag(n, rnd);
    let prev = -1;
    for (let round = 0; round < 200; round++) {
      const seen = new Set<number>();
      for (let k = 0; k < n; k++) {
        const v = next();
        assert(v >= 0 && v < n, `bag(${n}) out of range: ${v}`);
        assert(n === 1 || v !== prev, `bag(${n}) repeated ${v} (round ${round})`);
        seen.add(v);
        prev = v;
      }
      assert(seen.size === n, `bag(${n}) round ${round} missed a variant`);
    }
  }

  const stopped: number[] = [];
  const admit = limiter(2, 0.05);
  assert(admit(0, 1, () => stopped.push(0)), 'first voice admitted');
  assert(!admit(0.02, 1, () => stopped.push(1)), 'retrigger inside the cooldown dropped');
  assert(admit(0.1, 1, () => stopped.push(2)), 'second voice admitted');
  assert(admit(0.2, 1, () => stopped.push(3)) && stopped.join() === '0', 'third voice steals the oldest');
  assert(admit(5, 1, () => stopped.push(4)) && stopped.join() === '0', 'finished voices free their slots');
  // 6 simultaneous hits of one bank -> 1 plays, not 6 stacked
  const burst = limiter(3, 0.03);
  assert([0, 0, 0, 0, 0, 0].filter((t) => burst(t, 0.5, () => {})).length === 1, 'same-instant burst collapses to one voice');
}
