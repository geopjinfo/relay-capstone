/** About 800 tokens of English, the size most retrieval guides start from. */
export const CHUNK_CHARS = 3200;
/** Each chunk repeats the end of the one before, so a sentence cut at a boundary is whole once. */
export const CHUNK_OVERLAP_CHARS = 400;
/** The most chunks one document may make (the kb_documents check). */
export const MAX_CHUNKS = 2000;

/** Where to cut at or before `end`: a paragraph break, then a line, a sentence end, a space. */
function cutAt(text: string, start: number, end: number): number {
  if (end >= text.length) return text.length;
  // Never cut in the first half, so chunks stay near their size.
  const floor = start + Math.floor((end - start) / 2);
  for (const sep of ['\n\n', '\n', '. ', ' ']) {
    const at = text.lastIndexOf(sep, end - sep.length);
    if (at >= floor) return at + sep.length;
  }
  return end;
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
    const back = Math.max(end - overlap, start + 1);
    const word = text.slice(back, end).search(/\s\S/);
    start = word === -1 ? back : back + word + 1;
  }
  return chunks;
}
