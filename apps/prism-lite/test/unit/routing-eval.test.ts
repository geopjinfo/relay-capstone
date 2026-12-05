import { createHash } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseRoutingCases, type RoutingCase } from '../../src/domain/router/dataset.js';
import {
  evaluateRouting,
  fitLengthBaseline,
  formatRoutingReport,
  HELD_OUT_SHA256,
} from '../../src/domain/router/eval.js';
import { ROUTER_WEIGHTS } from '../../src/domain/router/weights.js';
import { runRoutingEval } from '../../src/routing-eval-cli.js';

const read = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const heldOutText = read('data/routing/heldout.jsonl');
const train = parseRoutingCases(read('data/routing/train.jsonl'), 'train');
const heldOut = parseRoutingCases(heldOutText, 'heldout');

const c = (id: string, tier: RoutingCase['tier'], chars: number): RoutingCase => ({
  id,
  tier,
  kind: 'plain',
  prompt: 'x'.repeat(chars),
});

describe('REQ-528: routing eval', () => {
  it('REQ-528: the held-out set is the one hashed before the router was first fitted', () => {
    expect(createHash('sha256').update(heldOutText).digest('hex')).toBe(HELD_OUT_SHA256);
  });

  it('REQ-528: no held-out case repeats a training id or prompt', () => {
    const ids = new Set(train.map((t) => t.id));
    const prompts = new Set(train.map((t) => t.prompt));
    expect(heldOut.filter((h) => ids.has(h.id) || prompts.has(h.prompt))).toEqual([]);
    expect(new Set(heldOut.map((h) => h.kind))).toEqual(
      new Set(['plain', 'short_hard', 'long_trivial']),
    );
  });

  it('REQ-528: the length baseline takes its best threshold from the training set', () => {
    const cases = [c('a_001', 'fast', 10), c('a_002', 'fast', 20), c('a_003', 'smart', 30)];
    expect(fitLengthBaseline(cases)).toEqual({ thresholdChars: 20, trainAccuracy: 1 });
    // 10 and 20 both get 3 of 4 right; a tie goes to the shorter threshold.
    const tied = [
      c('b_001', 'fast', 10),
      c('b_002', 'smart', 15),
      c('b_003', 'fast', 20),
      c('b_004', 'smart', 30),
    ];
    expect(fitLengthBaseline(tied)).toEqual({ thresholdChars: 10, trainAccuracy: 0.75 });
  });

  it('REQ-528: every held-out case is scored for both routers, and the totals add up', () => {
    const r = evaluateRouting(train, heldOut, ROUTER_WEIGHTS);
    expect(r.cases.map((x) => x.id)).toEqual(heldOut.map((h) => h.id));
    for (const who of ['auto', 'baseline'] as const) {
      const kinds = Object.values(r.byKind);
      expect(kinds.reduce((s, k) => s + k[who].total, 0)).toBe(heldOut.length);
      expect(kinds.reduce((s, k) => s + k[who].correct, 0)).toBe(r.overall[who].correct);
      expect(r.overall[who].correct).toBe(r.cases.filter((x) => x[who] === x.expected).length);
    }
    expect(r.trainedOn).toBe(ROUTER_WEIGHTS.trainedOn);
  });

  it('REQ-528: the report lists each case and the overall line, whatever the numbers', () => {
    const r = evaluateRouting(train, heldOut, ROUTER_WEIGHTS);
    const text = formatRoutingReport(r, 'heldout');
    for (const h of heldOut) expect(text).toContain(`${h.id} `);
    expect(text).toMatch(/^overall +\d+\/56 \(\d+\.\d%\) +\d+\/56 \(\d+\.\d%\)$/m);
    expect(text).toContain(`smart above ${String(r.baseline.thresholdChars)} chars`);
  });

  describe('REQ-528: the command', () => {
    /** A copy of the app's routing data, so a test can tamper with it. */
    function appCopy(): string {
      const dir = mkdtempSync(join(tmpdir(), 'routing-eval-'));
      mkdirSync(join(dir, 'data/routing'), { recursive: true });
      for (const f of ['train.jsonl', 'heldout.jsonl']) {
        copyFileSync(
          fileURLToPath(new URL(`../../data/routing/${f}`, import.meta.url)),
          join(dir, 'data/routing', f),
        );
      }
      return dir;
    }

    it('REQ-528: reports and exits 0, and --out writes the same report as JSON', () => {
      const dir = appCopy();
      const out = join(dir, 'report.json');
      const r = runRoutingEval(['--out', out], dir, ROUTER_WEIGHTS);
      expect([r.code, r.stderr]).toEqual([0, '']);
      expect(r.stdout).toMatch(/^overall /m);
      const json: unknown = JSON.parse(readFileSync(out, 'utf8'));
      expect(json).toMatchObject({ overall: { auto: { total: 56 }, baseline: { total: 56 } } });
    });

    it('REQ-528: an edited held-out set is refused, under its default name or named', () => {
      const dir = appCopy();
      const file = join(dir, 'data/routing/heldout.jsonl');
      appendFileSync(file, '\n');
      for (const argv of [[], ['--held-out', file]]) {
        const r = runRoutingEval(argv, dir, ROUTER_WEIGHTS);
        expect([r.code, r.stdout]).toEqual([2, '']);
        expect(r.stderr).toContain('not the held-out set D-1100 hashed');
      }
    });

    it('REQ-528: another set can be named, and an empty one is refused', () => {
      const dir = appCopy();
      const other = join(dir, 'other.jsonl');
      writeFileSync(other, `${heldOutText.split('\n').slice(0, 3).join('\n')}\n`);
      const r = runRoutingEval(['--held-out', other], dir, ROUTER_WEIGHTS);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/^overall +\d\/3 /m);
      writeFileSync(other, '\n');
      const empty = runRoutingEval(['--held-out', other], dir, ROUTER_WEIGHTS);
      expect(empty.code).toBe(1);
      expect(empty.stderr).toContain('has no cases');
    });

    it('REQ-528: a training set the weights were not fitted on is refused', () => {
      const dir = appCopy();
      appendFileSync(join(dir, 'data/routing/train.jsonl'), '\n');
      const r = runRoutingEval([], dir, ROUTER_WEIGHTS);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('pnpm prism:fit:routing');
    });

    it.each([['--held-out=missing.jsonl'], ['--held-out'], ['--bogus'], ['extra']])(
      'REQ-528: %j (bad flag or missing file) is an error, never a run on the default set',
      (...argv) => {
        const dir = appCopy();
        const r = runRoutingEval(argv, dir, ROUTER_WEIGHTS);
        expect(r.code).toBe(1);
        expect(r.stdout).toBe('');
      },
    );
  });
});
