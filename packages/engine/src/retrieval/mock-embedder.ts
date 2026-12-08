import { EMBEDDING_DIMS, type Embedder } from '../ports/embedder.js';

export const MOCK_EMBEDDING_MODEL = 'relay-mock-embed-1536';

// FNV-1a, 32 bit: cheap, stable across processes and platforms.
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Offline embeddings for tests and the graded-style demo (REQ-475): each word, lowercased, adds
 * +1 or -1 to one hashed dimension, then the vector is scaled to length 1. Texts sharing words
 * point the same way, so a search finds the passage that uses the query's words, with no model.
 */
export function mockEmbed(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIMS).fill(0);
  // NFC first, so a pasted "cafe\u0301" and a typed "caf\u00e9" are the same word.
  const words =
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  for (const w of words) {
    const h = fnv1a(w);
    const at = h % EMBEDDING_DIMS;
    v[at] = (v[at] ?? 0) + ((h >>> 16) & 1 ? 1 : -1);
  }
  let norm = Math.hypot(...v);
  // No words (punctuation only): a fixed direction, so the vector is never all zeros.
  if (norm === 0) {
    v[0] = 1;
    norm = 1;
  }
  return v.map((x) => x / norm);
}

export function createMockEmbedder(): Embedder {
  return {
    model: MOCK_EMBEDDING_MODEL,
    embed(texts, signal) {
      if (signal.aborted)
        return Promise.reject(new DOMException('embedding was aborted', 'AbortError'));
      return Promise.resolve(texts.map(mockEmbed));
    },
  };
}
