import type { KbDocument } from './dataset.js';

export interface KbChunk {
  readonly chunk_id: string;
  readonly doc_id: string;
  readonly seq: number;
  readonly heading: string;
  readonly text: string;
}

/**
 * Words a search may use. The query is at most 4,000 characters, so this only stops a pathological
 * one; any real ticket keeps every word, and a word the KB doesn't contain simply matches nothing.
 */
export const MAX_SEARCH_WORDS = 256;

const HEADER_LINE = /^(Doc ID|Audience|Version):/i;
// An opening fence; it closes on a line of the same character, at least as long (CommonMark).
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

// Postgres drops these anyway; keeping them out first means a polite opening can't use up the
// word budget before the words that say what the ticket is about.
const STOP_WORDS = new Set(
  (
    'a about above after again against all am an and any are as at be because been before being ' +
    'below between both but by can could did do does doing down during each few for from further ' +
    'had has have having he her here hers herself him himself his how i if in into is it its ' +
    'itself just me more most my myself no nor not now of off on once only other our ours ' +
    'ourselves out over own same she should so some such than that the their theirs them ' +
    'themselves then there these they this those through to too under until up very was we were ' +
    'what when where which while who whom why will with would you your yours yourself yourselves ' +
    'hi hello hey dear thanks thank please regards'
  ).split(' '),
);

/**
 * One chunk per `## ` section, in document order, numbered from 1, kept even when its body is
 * empty so its heading stays searchable. Text between the header lines and the first section
 * comes first, headed by the title. A `## ` inside a code fence isn't a heading.
 */
export function chunkKbDocument(doc: KbDocument): KbChunk[] {
  const preamble: string[] = [];
  const sections: { heading: string; lines: string[] }[] = [];
  let fence: string | undefined;
  for (const line of doc.content.split('\n')) {
    const marker = FENCE.exec(line)?.[1];
    if (fence === undefined && marker !== undefined) fence = marker;
    else if (
      fence !== undefined &&
      marker !== undefined &&
      marker[0] === fence[0] &&
      marker.length >= fence.length &&
      line.trim() === marker
    )
      fence = undefined;
    else if (fence === undefined && line.startsWith('## ')) {
      sections.push({ heading: line.slice(3).trim(), lines: [] });
      continue;
    }
    const current = sections.at(-1);
    if (current !== undefined) current.lines.push(line);
    else if (!line.startsWith('# ') && !HEADER_LINE.test(line.trim())) preamble.push(line);
  }
  const intro = preamble.join('\n').trim();
  return [
    ...(intro === '' && sections.length > 0 ? [] : [{ heading: doc.title, text: intro }]),
    ...sections.map((s) => ({ heading: s.heading, text: s.lines.join('\n').trim() })),
  ].map((s, i) => ({
    chunk_id: `${doc.doc_id}#${String(i + 1)}`,
    doc_id: doc.doc_id,
    seq: i + 1,
    heading: s.heading,
    text: s.text,
  }));
}

/**
 * The words of a query that go to Postgres: letters, marks and digits only, lower-cased,
 * distinct, without stop words, in order. They're joined with ` or ` for `websearch_to_tsquery`,
 * so `or` itself is dropped and nothing else in the text can act as query syntax.
 */
export function searchWords(query: string): string[] {
  const words = new Set<string>();
  for (const m of query
    .normalize('NFC')
    .toLowerCase()
    .matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    if (m[0] === 'or' || STOP_WORDS.has(m[0])) continue;
    words.add(m[0]);
    if (words.size === MAX_SEARCH_WORDS) break;
  }
  return [...words];
}
