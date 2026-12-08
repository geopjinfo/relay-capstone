import { createHash } from 'node:crypto';
import { normalize, type Embedder } from './embedder.js';
import { basicTokens } from './wordpiece.js';

/**
 * A deterministic stand-in for tests (REQ-525): each word adds a fixed signed direction, so the
 * same text gives the same vector and texts sharing words score higher than texts that don't. It
 * knows nothing about meaning, so it can't stand in for the model in the paraphrase eval.
 */
export function createFakeEmbedder(dimensions = 64): Embedder {
  return {
    model: `fake-${String(dimensions)}`,
    dimensions,
    embed(text) {
      const v = new Float32Array(dimensions);
      for (const word of basicTokens(text)) {
        const digest = createHash('sha256').update(word).digest();
        const slot = digest.readUInt32BE(0) % dimensions;
        v[slot] = (v[slot] ?? 0) + ((digest[4] ?? 0) % 2 === 0 ? 1 : -1);
      }
      return Promise.resolve(normalize(v));
    },
    close: () => Promise.resolve(),
  };
}
