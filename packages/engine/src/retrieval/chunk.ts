/** About 800 tokens of English, the size most retrieval guides start from. */
export const CHUNK_CHARS = 3200;
/** Each chunk repeats the end of the one before, so a sentence cut at a boundary is whole once. */
export const CHUNK_OVERLAP_CHARS = 400;
/** The most chunks one document may make (the kb_documents check). */
export const MAX_CHUNKS = 2000;

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** `at`, moved back one if it would split a surrogate pair (an emoji, CJK Extension B). */
function safe(text: string, at: number): number {
  return at > 0 && at < text.length && isLow(text.charCodeAt(at)) && isHigh(text.charCodeAt(at - 1))
    ? at - 1
    : at;
}

// Strongest first; the CJK full stop, question and exclamation marks end sentences with no space.
const BREAKS = ['\n\n', '\n', '. ', '? ', '! ', '\u3002', '\uff1f', '\uff01', ' '];

/** Where to cut at or before `end`: a paragraph break, then a line, a sentence end, a space. */
function cutAt(text: string, start: number, end: number): number {
  if (end >= text.length) return text.length;
  // Never cut in the first half, so chunks stay near their size.
  const floor = start + Math.floor((end - start) / 2);
  for (const sep of BREAKS) {
    const at = text.lastIndexOf(sep, end - sep.length);
    if (at >= floor) return at + sep.length;
  }
  // No break: cut at the size, but never inside a surrogate pair.
  const hard = safe(text, end);
  return hard > start ? hard : end;
}

/**
 * Splits a document into overlapping chunks of at most `size` characters, cutting at the
 * strongest break near the end of each. Whitespace-only chunks are dropped. Returns null when
 * the document would make more than MAX_CHUNKS.
 */
export function chunkText(
  text: string,
  size: number = CHUNK_CHARS,
  overlap: number = CHUNK_OVERLAP_CHARS,
): string[] | null {
  if (overlap >= size) throw new Error('overlap must be smaller than the chunk size');
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = cutAt(text, start, start + size);
    const piece = text.slice(start, end).trim();
    if (piece !== '') {
      if (chunks.length === MAX_CHUNKS) return null;
      chunks.push(piece);
    }
    if (end >= text.length) break;
    // Step back by the overlap to the start of a word, but always forward from the last start.
    const back = safe(text, Math.max(end - overlap, start + 1));
    const word = text.slice(back, end).search(/\s\S/);
    start = word === -1 ? (back > start ? back : start + 2) : back + word + 1;
  }
  return chunks;
}
