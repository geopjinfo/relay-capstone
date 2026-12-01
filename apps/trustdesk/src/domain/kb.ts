import type { KbDocument } from './dataset.js';

export interface KbChunk {
  readonly chunk_id: string;
  readonly doc_id: string;
  readonly seq: number;
  readonly heading: string;
  readonly text: string;
}

/** Words a search may use; more than this from one query adds noise, not recall. */
export const MAX_SEARCH_WORDS = 32;

const HEADER_LINE = /^(Doc ID|Audience|Version):/i;

/**
 * One chunk per `## ` section, in document order, numbered from 1. Text before the first
 * section (after the title and header lines) is a chunk headed by the title.
 */
export function chunkKbDocument(doc: KbDocument): KbChunk[] {
  const sections: { heading: string; lines: string[] }[] = [{ heading: doc.title, lines: [] }];
  for (const line of doc.content.split('\n')) {
    if (line.startsWith('## ')) sections.push({ heading: line.slice(3).trim(), lines: [] });
    else if (sections.length > 1 || !(line.startsWith('# ') || HEADER_LINE.test(line.trim())))
      sections.at(-1)?.lines.push(line);
  }
  return sections
    .map((s) => ({ heading: s.heading, text: s.lines.join('\n').trim() }))
    .filter((s) => s.text !== '')
    .map((s, i) => ({
      chunk_id: `${doc.doc_id}#${String(i + 1)}`,
      doc_id: doc.doc_id,
      seq: i + 1,
      heading: s.heading,
      text: s.text,
    }));
}

/**
 * The words of a query that go to Postgres: letters and digits only, lower-cased, distinct,
 * in order. The words are joined with ` or ` for `websearch_to_tsquery`, so `or` itself is
 * dropped and nothing else in the text can act as query syntax.
 */
export function searchWords(query: string): string[] {
  const words = new Set<string>();
  for (const m of query.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (m[0] === 'or') continue;
    words.add(m[0]);
    if (words.size === MAX_SEARCH_WORDS) break;
  }
  return [...words];
}
