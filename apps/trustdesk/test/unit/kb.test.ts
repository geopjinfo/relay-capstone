import { describe, expect, it } from 'vitest';
import { parseKbDocument, type KbDocument } from '../../src/domain/dataset.js';
import { chunkKbDocument, searchWords } from '../../src/domain/kb.js';

function doc(text: string): KbDocument {
  const d = parseKbDocument('knowledge_base/x.md', text);
  if (typeof d === 'string') throw new Error(d);
  return d;
}

const HEAD = '# Refunds\n\nDoc ID: KB-REFUND-001\nAudience: Support agents\nVersion: 2026.10\n';

describe('KB chunking', () => {
  it('REQ-542: one chunk per ## section, numbered from 1, without the title or header lines', () => {
    const chunks = chunkKbDocument(
      doc(`${HEAD}\n## Window\n\nThirty days from delivery.\n\n## Final sale\n\nNo refund.\n`),
    );
    expect(chunks).toEqual([
      {
        chunk_id: 'KB-REFUND-001#1',
        doc_id: 'KB-REFUND-001',
        seq: 1,
        heading: 'Window',
        text: 'Thirty days from delivery.',
      },
      {
        chunk_id: 'KB-REFUND-001#2',
        doc_id: 'KB-REFUND-001',
        seq: 2,
        heading: 'Final sale',
        text: 'No refund.',
      },
    ]);
  });

  it('REQ-542: a document without sections is one chunk headed by its title', () => {
    expect(chunkKbDocument(doc(`${HEAD}\nThirty days.\n\nAsk for a photo.\n`))).toEqual([
      {
        chunk_id: 'KB-REFUND-001#1',
        doc_id: 'KB-REFUND-001',
        seq: 1,
        heading: 'Refunds',
        text: 'Thirty days.\n\nAsk for a photo.',
      },
    ]);
  });

  it('REQ-542: text between the header lines and the first section is its own first chunk', () => {
    const chunks = chunkKbDocument(doc(`${HEAD}\nRead this first.\n\n## Window\n\nThirty days.\n`));
    expect(chunks.map((c) => [c.chunk_id, c.heading, c.text])).toEqual([
      ['KB-REFUND-001#1', 'Refunds', 'Read this first.'],
      ['KB-REFUND-001#2', 'Window', 'Thirty days.'],
    ]);
  });

  it('REQ-542: an empty section is dropped and ### stays inside its section', () => {
    const chunks = chunkKbDocument(
      doc(`${HEAD}\n## Empty\n\n## Window\n\n### Detail\n\nThirty days.\n`),
    );
    expect(chunks.map((c) => [c.chunk_id, c.heading, c.text])).toEqual([
      ['KB-REFUND-001#1', 'Window', '### Detail\n\nThirty days.'],
    ]);
  });
});

describe('KB search words', () => {
  it('REQ-542: keeps letters and digits only, lower-cased, distinct, at most 32', () => {
    expect(searchWords("Refund? it's 'damaged' & late | !x <-> REFUND")).toEqual([
      'refund',
      'it',
      's',
      'damaged',
      'late',
      'x',
    ]);
    expect(searchWords('!!! ???')).toEqual([]);
    expect(
      searchWords(Array.from({ length: 40 }, (_, i) => `w${String(i)}`).join(' ')),
    ).toHaveLength(32);
    expect(searchWords('Rückerstattung naïve 退款')).toEqual(['rückerstattung', 'naïve', '退款']);
  });

  it('REQ-542: drops the word "or", which would otherwise be read as an operator', () => {
    expect(searchWords('refund or replace OR return')).toEqual(['refund', 'replace', 'return']);
  });
});
