import { describe, expect, it } from 'vitest';
import {
  createMockEmbedder,
  EMBEDDING_DIMS,
  isUsableEmbedding,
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
    await expect(createMockEmbedder().embed(['x'], ac.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('REQ-475: composed and decomposed accents are the same word', () => {
    expect(mockEmbed('caf\u00e9 menu')).toEqual(mockEmbed('cafe\u0301 MENU'));
  });
});

describe('isUsableEmbedding (REQ-475)', () => {
  it('REQ-475: only a full-length, finite, non-zero vector is usable', () => {
    expect(isUsableEmbedding(mockEmbed('refunds take five days'))).toBe(true);
    expect(isUsableEmbedding(new Array<number>(EMBEDDING_DIMS).fill(0))).toBe(false);
    expect(isUsableEmbedding(new Array<number>(EMBEDDING_DIMS - 1).fill(0.1))).toBe(false);
    const nan = mockEmbed('x');
    nan[3] = Number.NaN;
    expect(isUsableEmbedding(nan)).toBe(false);
    const inf = mockEmbed('x');
    inf[3] = Number.POSITIVE_INFINITY;
    expect(isUsableEmbedding(inf)).toBe(false);
  });
});
