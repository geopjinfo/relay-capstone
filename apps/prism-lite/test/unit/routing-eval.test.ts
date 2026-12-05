import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseRoutingCases, type RoutingCase } from '../../src/domain/router/dataset.js';
import {
  evaluateRouting,
  fitLengthBaseline,
  formatRoutingReport,
  HELD_OUT_SHA256,
} from '../../src/domain/router/eval.js';
import { ROUTER_WEIGHTS } from '../../src/domain/router/weights.js';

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
});
