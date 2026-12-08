import { describe, expect, it } from 'vitest';
import {
  createMockEmbedder,
  EMBEDDING_DIMS,
  mockEmbed,
  MOCK_EMBEDDING_MODEL,
} from '../../../src/index.js';

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);

describe('mock embedder', () => {
  it('REQ-475: vectors are 1536 long, unit length, stable, and closer for texts sharing words', async () => {
    const e = createMockEmbedder();
    expect(e.model).toBe(MOCK_EMBEDDING_MODEL);
    const [refund, again, shipping] = await e.embed(
      ['How long do refunds take?', 'how long do REFUNDS take', 'Shipping to Canada'],
      new AbortController().signal,
    );
    expect(refund).toHaveLength(EMBEDDING_DIMS);
    expect(dot(refund ?? [], refund ?? [])).toBeCloseTo(1, 9);
    expect(again).toEqual(refund);
    const query = mockEmbed('when do refunds arrive');
    expect(dot(query, refund ?? [])).toBeGreaterThan(dot(query, shipping ?? []));
  });

  it('REQ-475: text with no words still gets a non-zero vector, and an aborted call throws', async () => {
    const v = mockEmbed('?!');
    expect(v[0]).toBe(1);
    const ac = new AbortController();
    ac.abort();
    await expect(createMockEmbedder().embed(['x'], ac.signal)).rejects.toThrow(/aborted/);
  });
});
