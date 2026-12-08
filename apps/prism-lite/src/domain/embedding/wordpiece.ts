// BERT's uncased WordPiece tokenizer, the one MiniLM was trained with (D-1722: written here rather
// than pulled in with a model library). It must split text exactly as the model saw it in
// training, or the vectors drift; the golden fixture pins that.

const CONTROL = /^\p{C}$/u;
// Line and paragraph separators split words too, as in the model's own tokenizer.
const SPACE = /^[\p{Zs}\p{Zl}\p{Zp}]$/u;
const PUNCT = /^\p{P}$/u;
const MARK = /\p{Mn}/gu;
// A word longer than this is one [UNK], as in BERT's reference tokenizer.
const MAX_WORD_CHARS = 100;

export type Vocab = ReadonlyMap<string, number>;

export class VocabError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VocabError';
  }
}

const SPECIAL = ['[PAD]', '[UNK]', '[CLS]', '[SEP]'] as const;

/** One token per line, its id the line number; the special tokens must be there. */
export function parseVocab(text: string): Vocab {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const vocab = new Map<string, number>();
  lines.forEach((raw, i) => {
    const token = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (token === '') throw new VocabError(`vocab line ${String(i + 1)} is empty`);
    if (vocab.has(token)) throw new VocabError(`vocab line ${String(i + 1)} repeats ${token}`);
    vocab.set(token, i);
  });
  for (const token of SPECIAL) {
    if (!vocab.has(token)) throw new VocabError(`vocab has no ${token}`);
  }
  return vocab;
}

function isPunct(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  // BERT counts every non-alphanumeric ASCII symbol as punctuation, like $ and ^.
  if ((cp >= 33 && cp <= 47) || (cp >= 58 && cp <= 64) || (cp >= 91 && cp <= 96)) return true;
  if (cp >= 123 && cp <= 126) return true;
  return PUNCT.test(ch);
}

function isCjk(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  );
}

function* splitWord(raw: string): Generator<string> {
  // One character at a time, as the model's tokenizer does: a final capital sigma becomes σ, not ς.
  let lower = '';
  for (const ch of raw) lower += ch.toLowerCase();
  const word = lower.normalize('NFD').replace(MARK, '');
  let current = '';
  for (const ch of word) {
    if (isPunct(ch)) {
      if (current !== '') yield current;
      yield ch;
      current = '';
    } else {
      current += ch;
    }
  }
  if (current !== '') yield current;
}

/**
 * Lowercases, strips accents, and splits on whitespace, punctuation and CJK characters, one word
 * at a time so a caller can stop once it has enough.
 */
export function* words(text: string): Generator<string> {
  let raw = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const whitespace = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || SPACE.test(ch);
    if (cp === 0 || cp === 0xfffd || (!whitespace && CONTROL.test(ch))) continue;
    if (whitespace || isCjk(cp)) {
      if (raw !== '') yield* splitWord(raw);
      raw = '';
      if (!whitespace) yield* splitWord(ch);
    } else {
      raw += ch;
    }
  }
  if (raw !== '') yield* splitWord(raw);
}

export function basicTokens(text: string): string[] {
  return [...words(text)];
}

/** Greedy longest-match pieces of one word; a word with any unmatched part is one [UNK]. */
export function wordPieces(word: string, vocab: Vocab): string[] {
  // Code points, as Python's str indexes them; a piece never splits a surrogate pair.
  const chars: string[] = [];
  for (const ch of word) chars.push(ch);
  if (chars.length > MAX_WORD_CHARS) return ['[UNK]'];
  const pieces: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = chars.length;
    let found: string | null = null;
    while (start < end) {
      const body = chars.slice(start, end).join('');
      const piece = start === 0 ? body : `##${body}`;
      if (vocab.has(piece)) {
        found = piece;
        break;
      }
      end -= 1;
    }
    if (found === null) return ['[UNK]'];
    pieces.push(found);
    start = end;
  }
  return pieces;
}

/** Token ids with [CLS] and [SEP], cut to `maxTokens` in all. */
export function encode(text: string, vocab: Vocab, maxTokens: number): number[] {
  if (maxTokens < 2) throw new RangeError('maxTokens must leave room for [CLS] and [SEP]');
  const pieces: string[] = [];
  for (const word of words(text)) {
    pieces.push(...wordPieces(word, vocab));
    if (pieces.length >= maxTokens - 2) break;
  }
  const tokens = ['[CLS]', ...pieces.slice(0, maxTokens - 2), '[SEP]'];
  return tokens.map((t) => vocab.get(t) ?? vocab.get('[UNK]') ?? 0);
}
