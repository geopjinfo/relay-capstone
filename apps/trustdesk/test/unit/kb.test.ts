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

  it('REQ-542: an empty section is kept, ### stays inside its section, and fenced ## is text', () => {
    const chunks = chunkKbDocument(
      doc(
        `${HEAD}\n## Empty\n\n## Window\n\n### Detail\n\nThirty days.\n\n\`\`\`\n## not a heading\n\`\`\`\n`,
      ),
    );
    expect(chunks.map((c) => [c.chunk_id, c.heading, c.text])).toEqual([
      ['KB-REFUND-001#1', 'Empty', ''],
      ['KB-REFUND-001#2', 'Window', '### Detail\n\nThirty days.\n\n```\n## not a heading\n```'],
    ]);
  });
});

describe('KB search words', () => {
  it('REQ-542: keeps letters, marks and digits only, lower-cased, distinct, no stop words', () => {
    expect(searchWords("Refund? it's 'damaged' & late | !x <-> REFUND")).toEqual([
      'refund',
      's',
      'damaged',
      'late',
      'x',
    ]);
    expect(searchWords('!!! ???')).toEqual([]);
    expect(searchWords('Rückerstattung naïve 退款 नमस्ते')).toEqual([
      'rückerstattung',
      'naïve',
      '退款',
      'नमस्ते',
    ]);
    expect(searchWords('cafe\u0301')).toEqual(['café']);
  });

  it('REQ-542: past 32 words the longest are kept, so a polite opening cannot crowd out the subject', () => {
    expect(
      searchWords(Array.from({ length: 40 }, (_, i) => `w${String(i)}`).join(' ')),
    ).toHaveLength(32);
    const intro = Array.from({ length: 40 }, (_, i) => `ok${String(i)}`).join(' ');
    const words = searchWords(`Hi team, I hope you are well. ${intro} My parcel tracking stalled.`);
    expect(words).toHaveLength(32);
    expect(words).toEqual(expect.arrayContaining(['parcel', 'tracking', 'stalled']));
  });

  it('REQ-542: drops the word "or", which would otherwise be read as an operator', () => {
    expect(searchWords('refund or replace OR return')).toEqual(['refund', 'replace', 'return']);
  });
});
