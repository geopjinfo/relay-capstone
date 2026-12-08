import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EmbedderFileError, loadOnnxEmbedder } from '../../src/clients/onnx-embedder.js';
import { normalize, similarity, type Embedder } from '../../src/domain/embedding/embedder.js';
import { createFakeEmbedder } from '../../src/domain/embedding/fake-embedder.js';
import {
  basicTokens,
  encode,
  parseVocab,
  VocabError,
  wordPieces,
} from '../../src/domain/embedding/wordpiece.js';

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/embedder/${name}`, import.meta.url));
const sha256 = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex');

const Golden = z.strictObject({
  maxTokens: z.number().int(),
  hidden: z.number().int(),
  cases: z.array(
    z.strictObject({
      text: z.string(),
      ids: z.array(z.number().int()),
      vector: z.array(z.number()),
    }),
  ),
});

describe('REQ-525: WordPiece tokenizer', () => {
  const vocab = parseVocab(
    ['[PAD]', '[UNK]', '[CLS]', '[SEP]', 'un', '##aff', '##able', 'cafe', 'a', ','].join('\n'),
  );

  it('REQ-525: lowercases, strips accents and splits punctuation, whitespace and CJK', () => {
    expect(basicTokens(' Héllo,\tWORLD!! 中文x\u0000 $5 ')).toEqual([
      'hello',
      ',',
      'world',
      '!',
      '!',
      '中',
      '文',
      'x',
      '$',
      '5',
    ]);
    expect(basicTokens('　 \n')).toEqual([]);
    // Line and paragraph separators split words, and a final capital sigma lowercases to σ.
    expect(basicTokens('hello\u2028world\u2029x')).toEqual(['hello', 'world', 'x']);
    expect(basicTokens('ΟΔΟΣ')).toEqual(['οδοσ']);
  });

  it('REQ-525: takes the longest piece first and makes an unmatched word one [UNK]', () => {
    expect(wordPieces('unaffable', vocab)).toEqual(['un', '##aff', '##able']);
    expect(wordPieces('unaffx', vocab)).toEqual(['[UNK]']);
    expect(wordPieces('a'.repeat(101), vocab)).toEqual(['[UNK]']);
  });

  it('REQ-525: wraps ids in [CLS] and [SEP] and cuts to the token limit', () => {
    expect(encode('Café, unaffable', vocab, 16)).toEqual([2, 7, 9, 4, 5, 6, 3]);
    expect(encode('a a a a a', vocab, 4)).toEqual([2, 8, 8, 3]);
    expect(() => encode('a', vocab, 1)).toThrow(RangeError);
  });

  it('REQ-525: stops reading a long text once it has enough tokens', () => {
    let lookups = 0;
    const counting = new Map(vocab);
    const has = counting.has.bind(counting);
    counting.has = (key: string) => {
      lookups += 1;
      return has(key);
    };
    expect(encode('a '.repeat(2_000_000), counting, 8)).toHaveLength(8);
    expect(lookups).toBe(6);
  });

  it('REQ-525: refuses a vocab with a blank or repeated line or no special tokens', () => {
    expect(() => parseVocab('[PAD]\n\n[UNK]')).toThrow(VocabError);
    expect(() => parseVocab('[PAD]\n[UNK]\n[CLS]\n[SEP]\n[SEP]')).toThrow(/line 5 repeats/);
    expect(() => parseVocab('[PAD]\n[UNK]\n[CLS]\n')).toThrow(/no \[SEP\]/);
    expect(parseVocab('[PAD]\r\n[UNK]\r\n[CLS]\r\n[SEP]\r\n').get('[SEP]')).toBe(3);
  });
});

describe('REQ-525: ONNX embedder on the pinned runtime', () => {
  let embedder: Embedder;
  let golden: z.infer<typeof Golden>;
  const config = async () => ({
    name: 'tiny-bert',
    modelPath: fixture('tiny-bert.onnx'),
    modelSha256: await sha256(fixture('tiny-bert.onnx')),
    vocabPath: fixture('vocab.txt'),
    vocabSha256: await sha256(fixture('vocab.txt')),
    maxTokens: 16,
  });

  beforeAll(async () => {
    golden = Golden.parse(JSON.parse(await readFile(fixture('golden.json'), 'utf8')));
    embedder = await loadOnnxEmbedder(await config());
  });
  afterAll(async () => {
    await embedder.close();
  });

  it('REQ-525: matches the reference vectors within 1e-4, the same on every run', async () => {
    const vocab = parseVocab(await readFile(fixture('vocab.txt'), 'utf8'));
    expect(embedder.dimensions).toBe(golden.hidden);
    expect(process.env.ORT_DISABLE_TELEMETRY).toBe('1');
    expect(embedder.model).toMatch(/^tiny-bert@[0-9a-f]{12}$/);
    for (const c of golden.cases) {
      expect(encode(c.text, vocab, golden.maxTokens), c.text).toEqual(c.ids);
      const first = await embedder.embed(c.text);
      first.forEach((v, i) => {
        expect(Math.abs(v - (c.vector[i] ?? NaN)), `${c.text}[${String(i)}]`).toBeLessThan(1e-4);
      });
      expect(await embedder.embed(c.text)).toEqual(first);
    }
  });

  it('REQ-525: answers concurrent calls with the same vectors as one at a time', async () => {
    const texts = golden.cases.map((c) => c.text);
    const together = await Promise.all(texts.map((t) => embedder.embed(t)));
    for (const [i, t] of texts.entries()) expect(together[i]).toEqual(await embedder.embed(t));
  });

  describe('a file that is not the pinned one', () => {
    let dir: string;
    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'embedder-'));
    });
    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('REQ-525: refuses a model or vocab whose sha256 differs, naming both hashes', async () => {
      const good = await config();
      await expect(loadOnnxEmbedder({ ...good, modelSha256: '0'.repeat(64) })).rejects.toThrow(
        new RegExp(`embedding model at .* has sha256 ${good.modelSha256}, expected 0{64}`),
      );
      const vocab = join(dir, 'vocab.txt');
      await writeFile(vocab, `${await readFile(good.vocabPath, 'utf8')}extra\n`);
      await expect(loadOnnxEmbedder({ ...good, vocabPath: vocab })).rejects.toThrow(
        EmbedderFileError,
      );
    });

    it('REQ-525: refuses a pinned vocab or model whose content is unusable', async () => {
      const good = await config();
      const vocab = join(dir, 'repeated.txt');
      await writeFile(vocab, `${await readFile(good.vocabPath, 'utf8')}the\n`);
      await expect(
        loadOnnxEmbedder({ ...good, vocabPath: vocab, vocabSha256: await sha256(vocab) }),
      ).rejects.toThrow(/embedding vocab at .* repeats the/);
      await expect(
        loadOnnxEmbedder({
          ...good,
          modelPath: good.vocabPath,
          modelSha256: good.vocabSha256,
        }),
      ).rejects.toThrow(/embedding model at .* did not load/);
    });

    it('REQ-525: refuses a missing file', async () => {
      const good = await config();
      await expect(
        loadOnnxEmbedder({ ...good, modelPath: join(dir, 'missing.onnx') }),
      ).rejects.toThrow(/cannot read the embedding model/);
    });
  });
});

describe('REQ-525: deterministic fake embedder for tests', () => {
  it('REQ-525: gives the same unit vector for the same text, closer for shared words', async () => {
    const fake = createFakeEmbedder(32);
    const a = await fake.embed('Where is my order?');
    expect(await fake.embed('  where is my ORDER?')).toEqual(a);
    expect(similarity(a, a)).toBeCloseTo(1, 6);
    const near = similarity(a, await fake.embed('where is my parcel'));
    const far = similarity(a, await fake.embed('cancel the subscription today'));
    expect(near).toBeGreaterThan(far);
    expect(fake.dimensions).toBe(32);
    expect(fake.model).toBe('fake-32');
  });

  it('REQ-525: keeps a zero vector zero and refuses vectors of different lengths', () => {
    expect([...normalize(new Float32Array(3))]).toEqual([0, 0, 0]);
    expect(() => similarity(new Float32Array(2), new Float32Array(3))).toThrow(RangeError);
  });
});
