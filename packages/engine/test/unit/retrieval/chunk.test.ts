import { describe, expect, it } from 'vitest';
import { chunkText, CHUNK_CHARS, MAX_CHUNKS } from '../../../src/index.js';

describe('chunkText', () => {
  it('REQ-475: a short document is one chunk, trimmed', () => {
    expect(chunkText('  Refunds take five days.  ')).toEqual(['Refunds take five days.']);
    expect(chunkText('')).toEqual([]);
    expect(chunkText('   \n\n  ')).toEqual([]);
  });

  it('REQ-475: a long document splits at paragraph breaks, each chunk within the size, with overlap', () => {
    const para = (n: number) => `Paragraph ${String(n)} ${'word '.repeat(150).trim()}.`;
    const text = Array.from({ length: 12 }, (_, i) => para(i)).join('\n\n');
    const chunks = chunkText(text) ?? [];
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(CHUNK_CHARS);
    // Every paragraph's opening survives somewhere whole.
    for (let i = 0; i < 12; i++)
      expect(chunks.some((c) => c.includes(`Paragraph ${String(i)} word`))).toBe(true);
    // Consecutive chunks share text, and each starts at a word.
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1] ?? '';
      const head = (chunks[i] ?? '').slice(0, 20);
      expect(prev.includes(head) || /^Paragraph/.test(head)).toBe(true);
      expect(head).toMatch(/^\S/);
    }
  });

  it('REQ-475: text with no break is cut at the size, and the walk always moves forward', () => {
    const text = 'x'.repeat(250);
    const chunks = chunkText(text, 100, 30) ?? [];
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 100, 40]);
    expect(chunks.join('').length).toBeGreaterThanOrEqual(250);
  });

  it('REQ-475: sentence and line breaks are used when there is no paragraph break', () => {
    expect(chunkText('aaaa aaaa. bbbb bbbb. cccc', 14, 2)?.[0]).toBe('aaaa aaaa.');
    expect(chunkText('aaaa aaaa\nbbbb bbbb\ncccc', 14, 2)?.[0]).toBe('aaaa aaaa');
  });

  it('REQ-475: a hard cut never splits a surrogate pair, and CJK sentence ends are breaks', () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    for (const size of [99, 100, 101]) {
      const chunks = chunkText('\u{1F600}'.repeat(300), size, 31) ?? [];
      expect(chunks.length).toBeGreaterThan(1);
      for (const c of chunks) expect(lone.test(c), `size ${String(size)}`).toBe(false);
    }
    const cjk = '\u4f60\u597d\u4e16\u754c\u3002'.repeat(10);
    expect(chunkText(cjk, 12, 2)?.[0]).toBe(
      '\u4f60\u597d\u4e16\u754c\u3002\u4f60\u597d\u4e16\u754c\u3002',
    );
  });

  it('REQ-475: a document that would make more than 2,000 chunks is refused, and a bad overlap throws', () => {
    expect(chunkText('ab '.repeat(MAX_CHUNKS * 2), 4, 1)).toBeNull();
    expect(() => chunkText('text', 10, 10)).toThrow(/overlap/);
  });
});
