import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runCacheEval, similarityWith } from '../../src/cache-eval-cli.js';
import {
  curveOf,
  evaluateCache,
  formatCacheReport,
  pickThreshold,
  pointAt,
  scoreSplit,
  THRESHOLDS,
  type ScoredCase,
} from '../../src/domain/cache/eval.js';
import type { Embedder } from '../../src/domain/embedding/embedder.js';
import { createFakeEmbedder } from '../../src/domain/embedding/fake-embedder.js';

const APP = fileURLToPath(new URL('../../', import.meta.url));
const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/embedder/${name}`, import.meta.url));
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

const scored = (
  id: string,
  kind: ScoredCase['kind'],
  similarity: number,
  group = 'g01',
): ScoredCase => ({
  id,
  group,
  kind,
  label: kind === 'paraphrase' ? 'hit' : 'miss',
  similarity,
});

// Paraphrases at 0.93 and 0.81; the closest near miss at 0.86, so 0.87 is the lowest clean point.
const CALIBRATION = [
  scored('pc_001', 'paraphrase', 0.93),
  scored('pc_002', 'paraphrase', 0.81),
  scored('pc_003', 'entity_swap', 0.86),
  scored('pc_004', 'inverted', 0.7),
  scored('pc_005', 'unrelated', 0.1),
];
const HELD_OUT = [
  scored('ph_001', 'paraphrase', 0.9, 'g02'),
  scored('ph_002', 'paraphrase', 0.85, 'g02'),
  scored('ph_003', 'number_change', 0.88, 'g02'),
  scored('ph_004', 'detail_change', 0.5, 'g02'),
];

describe('REQ-526: semantic cache eval', () => {
  it('REQ-526: the threshold is the lowest on the grid with no false hit on calibration', () => {
    const curve = curveOf(CALIBRATION);
    expect(curve.map((p) => p.threshold)).toEqual(THRESHOLDS);
    expect(THRESHOLDS[0]).toBe(0.5);
    expect(THRESHOLDS.at(-1)).toBe(1);
    expect(pickThreshold(curve)).toEqual({ threshold: 0.87, clean: true });
    expect(pointAt(CALIBRATION, 0.86)).toEqual({
      threshold: 0.86,
      hits: 1,
      falseHits: 1,
      hitRate: 0.5,
      falseHitRate: 0.3333,
    });
  });

  it('REQ-526: a set no threshold separates picks 1 and says so', () => {
    const tied = [scored('pc_001', 'paraphrase', 0.9), scored('pc_002', 'inverted', 1)];
    expect(pickThreshold(curveOf(tied))).toEqual({ threshold: 1, clean: false });
    const report = evaluateCache('m', tied, HELD_OUT);
    expect(report.separable).toBe(false);
    expect(formatCacheReport(report, { calibration: 'c', heldOut: 'h' })).toContain(
      'do not turn the cache on',
    );
  });

  it('REQ-526: the pick never reads the held-out split, which is scored at the calibration threshold', () => {
    const a = evaluateCache('m', CALIBRATION, HELD_OUT);
    const b = evaluateCache('m', CALIBRATION, [scored('ph_009', 'unrelated', 0.99)]);
    expect([a.threshold, b.threshold]).toEqual([0.87, 0.87]);
    expect(a.thresholdSource).toBe('calibration');
    expect(a.heldOut).toMatchObject({ hits: 1, paraphrases: 2, falseHits: 1, misses: 2 });
    expect(a.heldOut.byKind).toMatchObject({
      paraphrase: { total: 2, wrong: 1 },
      number_change: { total: 1, wrong: 1 },
      detail_change: { total: 1, wrong: 0 },
      entity_swap: { total: 0, wrong: 0 },
    });
  });

  it('REQ-526: a given threshold is used as is, to check a recorded one', () => {
    const r = evaluateCache('m', CALIBRATION, HELD_OUT, 0.8);
    expect([r.threshold, r.thresholdSource, r.picked]).toEqual([0.8, 'given', 0.87]);
    expect(formatCacheReport(r, { calibration: 'c', heldOut: 'h' })).toContain(
      'given, not picked (calibration picks 0.87)',
    );
    expect(scoreSplit(HELD_OUT, 0.8)).toMatchObject({ hits: 2, falseHits: 1 });
  });

  it('REQ-526: a score just under the threshold is not served, as in the gateway, and prints unrounded', () => {
    const near = [
      scored('ph_001', 'paraphrase', 0.86996),
      scored('ph_002', 'entity_swap', 0.86996),
    ];
    expect(pointAt(near, 0.87)).toMatchObject({ hits: 0, falseHits: 0 });
    const report = evaluateCache('m', CALIBRATION, near);
    expect(report.threshold).toBe(0.87);
    expect(formatCacheReport(report, { calibration: 'c', heldOut: 'h' })).toMatch(
      /ph_001 paraphrase +0\.869960/,
    );
  });

  it('REQ-526: an exact match once normalised scores 1 without embedding, as the gateway does', async () => {
    const inner = createFakeEmbedder(64);
    const texts: string[] = [];
    const embedder: Embedder = {
      ...inner,
      embed: (t) => {
        texts.push(t);
        return inner.embed(t);
      },
    };
    const sim = similarityWith(embedder);
    expect(await sim('Where is my order?', '  WHERE is my\norder? ')).toBe(1);
    expect(texts).toEqual([]);
    await sim('Where is my order?', 'Has my order shipped?');
    await sim('Where is my order?', 'Track my parcel.');
    // Each text is embedded once, however many cases share it.
    expect(texts).toEqual(['Where is my order?', 'Has my order shipped?', 'Track my parcel.']);
  });

  it('REQ-526: pnpm prism:eval:cache runs the whole set on the fake embedder and marks its numbers', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'cache-eval-')), 'report.json');
    const result = await runCacheEval(['--fake', '--out', out], APP);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('these numbers say nothing about the cache');
    expect(result.stdout).toMatch(/calibration +hits \d+\/32/);
    expect(result.stdout).toMatch(/held-out +hits \d+\/48 .* false hits \d+\/72/);
    const report: unknown = JSON.parse(readFileSync(out, 'utf8'));
    expect(report).toHaveProperty('embedModel', 'fake-384');
    expect(report).toHaveProperty('heldOutCases.length', 120);
    expect(report).toHaveProperty('curve.length', THRESHOLDS.length);
  });

  it('REQ-526: the same command runs an ONNX model, pinned by hash, and names it by file', async () => {
    const args = [
      '--model',
      fixture('tiny-bert.onnx'),
      '--model-sha256',
      sha(fixture('tiny-bert.onnx')),
      '--vocab',
      fixture('vocab.txt'),
      '--vocab-sha256',
      sha(fixture('vocab.txt')),
      '--max-tokens',
      '16',
    ];
    const result = await runCacheEval(args, APP);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/embedding model: tiny-bert@[0-9a-f]{12}/);
    expect(result.stdout).not.toContain('fake embedder');

    const wrong = await runCacheEval(
      args.map((a, i) => (args[i - 1] === '--model-sha256' ? '0'.repeat(64) : a)),
      APP,
    );
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toMatch(/sha256/i);

    const missing = await runCacheEval(
      args.map((a, i) => (args[i - 1] === '--model' ? fixture('no-such.onnx') : a)),
      APP,
    );
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('no-such.onnx');
  });

  it('REQ-526: either split changed since D-1443 hashed it exits 2', async () => {
    for (const file of ['calibration.jsonl', 'heldout.jsonl']) {
      const dir = mkdtempSync(join(tmpdir(), 'cache-eval-app-'));
      mkdirSync(join(dir, 'data/cache'), { recursive: true });
      for (const f of ['calibration.jsonl', 'heldout.jsonl']) {
        copyFileSync(join(APP, 'data/cache', f), join(dir, 'data/cache', f));
      }
      writeFileSync(
        join(dir, 'data/cache', file),
        `${readFileSync(join(APP, 'data/cache', file), 'utf8')}\n\n`,
      );
      const result = await runCacheEval(['--fake'], dir);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`data/cache/${file} is not the set D-1443 hashed`);
    }
  });

  it.each([
    [['--bogus'], 'Unknown option'],
    [['--fake', '--threshold', '0'], '--threshold must be above 0'],
    [['--fake', '--threshold', 'x'], '--threshold must be above 0'],
    [['--fake', '--max-tokens', '4'], '--max-tokens must be'],
    [[], '--vocab-sha256 is required'],
    [['--fake', '--vocab', 'v.txt'], '--fake takes no model flags'],
  ])('REQ-526: %j is a usage error, exit 1', async (argv, message) => {
    const result = await runCacheEval(argv, APP);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toContain('usage: pnpm prism:eval:cache');
  });
});
