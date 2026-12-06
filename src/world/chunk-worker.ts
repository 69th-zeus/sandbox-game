import { createGround, type Ground } from './ground';
import { buildChunk, transferables, type ChunkInit } from './scatter';

/**
 * M6 chunk worker: terrain heights + normals + splat, physics samples and every scatter list of a 32 m chunk, from
 * (seed, cx, cz) alone. Messages: { type: 'init', init } (new seed / generation), then { type: 'chunk', cx, cz };
 * replies with a ChunkData whose typed arrays are transferred. Requests are handled in order.
 */
let init: ChunkInit | null = null;
let ground: Ground | null = null;

self.onmessage = (e: MessageEvent) => {
  const m = e.data;
  if (m.type === 'init') {
    init = m.init as ChunkInit;
    ground = createGround(init.seed);
  } else if (m.type === 'chunk' && init && ground) {
    const d = buildChunk(ground, m.cx, m.cz, init);
    self.postMessage(d, { transfer: transferables(d) });
  }
};
