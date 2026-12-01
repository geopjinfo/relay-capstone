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
const FENCE = /^\s*(```|~~~)/;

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
  let fenced = false;
  for (const line of doc.content.split('\n')) {
    if (FENCE.test(line)) fenced = !fenced;
    if (!fenced && line.startsWith('## ')) {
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
 * distinct, without stop words. Past the cap the longest words are kept, in their original
 * order. They're joined with ` or ` for `websearch_to_tsquery`, so `or` itself is dropped and
 * nothing else in the text can act as query syntax.
 */
export function searchWords(query: string): string[] {
  const words = new Set<string>();
  for (const m of query
    .normalize('NFC')
    .toLowerCase()
    .matchAll(/[\p{L}\p{M}\p{N}]+/gu))
    if (m[0] !== 'or' && !STOP_WORDS.has(m[0])) words.add(m[0]);
  const all = [...words];
  if (all.length <= MAX_SEARCH_WORDS) return all;
  const keep = new Set(
    all
      .map((w, i) => ({ w, i }))
      .sort((a, b) => b.w.length - a.w.length || a.i - b.i)
      .slice(0, MAX_SEARCH_WORDS)
      .map((x) => x.w),
  );
  return all.filter((w) => keep.has(w));
}
