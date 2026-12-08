import { describe, expect, it } from 'vitest';
import type { AiInsightWeek, AiInsightWorkflow } from '@relay/db';
import {
  changePct,
  computeInsights,
  dollars,
  insightWeek,
  MAX_SUGGESTIONS,
  type InsightBudget,
} from '../../../src/lib/ai-insights.js';

const AS_OF = new Date('2026-11-30T15:00:00Z');
const wf = (id: string, over: Partial<AiInsightWorkflow> = {}): AiInsightWorkflow => ({
  workflowId: id,
  weekMicros: '0',
  priorMicros: '0',
  calls: 1,
  repairMicros: '0',
  promptTokens: 0,
  completionTokens: 0,
  topModel: null,
  ...over,
});
const week = (over: Partial<AiInsightWeek> = {}): AiInsightWeek => ({
  weekMicros: '0',
  priorMicros: '0',
  workflows: [],
  prices: [],
  ...over,
});
const BIG = { model: 'big', inputPerMillionMicros: '3000000', outputPerMillionMicros: '15000000' };
const SMALL = { model: 'small', inputPerMillionMicros: '150000', outputPerMillionMicros: '600000' };

describe('AI insights (REQ-599)', () => {
  it('REQ-599: the week is the 7 whole UTC days before as_of, and money reads to the cent', () => {
    expect(insightWeek(AS_OF)).toEqual({
      from: '2026-11-23T00:00:00Z',
      end: '2026-11-30T00:00:00Z',
      to: '2026-11-29',
    });
    expect(insightWeek(new Date('2026-11-30T00:00:00Z')).to).toBe('2026-11-29');
    expect(dollars(0n)).toBe('$0.00');
    expect(dollars(12_344_999n)).toBe('$12.34');
    expect(dollars(12_345_000n)).toBe('$12.35');
    expect(changePct(150n, 100n)).toBe(50);
    expect(changePct(2n, 3n)).toBe(-33);
    expect(changePct(1n, 200n)).toBe(-100);
    expect(changePct(5n, 0n)).toBeNull();
  });

  it('REQ-599: repair calls over a fifth of a workflow and over $1 make a suggestion with their cost as the saving', () => {
    const out = computeInsights({
      asOf: AS_OF,
      week: week({
        weekMicros: '20000000',
        workflows: [
          wf('wf_heavy', { weekMicros: '10000000', repairMicros: '2000000' }),
          wf('wf_light', { weekMicros: '10000000', repairMicros: '1999999' }),
          wf('wf_cents', { weekMicros: '1000000', repairMicros: '999999' }),
        ],
      }),
      budgets: [],
      openAnomalies: null,
    });
    expect(out.suggestions).toEqual([
      { kind: 'cap_repair_calls', workflowId: 'wf_heavy', savingMicros: 2_000_000n },
    ]);
  });

  it("REQ-599: a cheaper model the workspace already runs is suggested at this week's tokens, never a dearer one", () => {
    const tokens = { promptTokens: 2_000_000, completionTokens: 100_000 };
    const out = computeInsights({
      asOf: AS_OF,
      week: week({
        weekMicros: '9000000',
        workflows: [
          wf('wf_big', { weekMicros: '7500000', topModel: 'big', ...tokens }),
          wf('wf_small', { weekMicros: '1500000', topModel: 'small', ...tokens }),
          wf('wf_unpriced', { weekMicros: '0', topModel: 'mystery', ...tokens }),
        ],
        prices: [BIG, SMALL],
      }),
      budgets: [],
      openAnomalies: null,
    });
    // big: 6.00 + 1.50 = 7.50; small: 0.30 + 0.06 = 0.36.
    expect(out.suggestions).toEqual([
      {
        kind: 'cheaper_model',
        workflowId: 'wf_big',
        model: 'big',
        cheaperModel: 'small',
        savingMicros: 7_140_000n,
      },
    ]);
  });

  it('REQ-599: a saving rounds the dearer cost down and the cheaper one up, so it is never overstated', () => {
    // 1,000,001 prompt tokens: 3,000,004.000001 micros on big (down to 3,000,004), 150,000.15 on small (up to 150,001).
    const out = computeInsights({
      asOf: AS_OF,
      week: week({
        weekMicros: '3000003',
        workflows: [
          wf('wf_odd', { weekMicros: '3000003', topModel: 'big', promptTokens: 1_000_001 }),
        ],
        prices: [
          { ...BIG, inputPerMillionMicros: '3000001' },
          { ...SMALL, inputPerMillionMicros: '150000' },
        ],
      }),
      budgets: [],
      openAnomalies: null,
    });
    expect(out.suggestions).toEqual([
      expect.objectContaining({ kind: 'cheaper_model', savingMicros: 2_850_003n }),
    ]);
  });

  it('REQ-599: budgets and open flags lead, savings follow dearest first, and the list is capped', () => {
    const budgets: InsightBudget[] = [
      { scope: 'workspace', workflowId: '', status: 'will_hit', hitOn: '2026-12-20' },
      { scope: 'workflow', workflowId: 'wf_1', status: 'hit', hitOn: null },
    ];
    const workflows = [1, 2, 3, 4, 5].map((n) =>
      wf(`wf_${String(n)}`, { weekMicros: '10000000', repairMicros: `${String(n)}000000` }),
    );
    const out = computeInsights({
      asOf: AS_OF,
      week: week({ weekMicros: '50000000', workflows }),
      budgets,
      openAnomalies: 2,
    });
    expect(out.suggestions).toHaveLength(MAX_SUGGESTIONS);
    expect(out.suggestions.map((s) => [s.kind, 'workflowId' in s ? s.workflowId : null])).toEqual([
      ['budget_change', null],
      ['budget_change', 'wf_1'],
      ['review_anomalies', null],
      ['cap_repair_calls', 'wf_5'],
      ['cap_repair_calls', 'wf_4'],
    ]);
    expect(out.summary).toBe(
      'AI spend from 2026-11-23 to 2026-11-29 was $50.00. wf_1 spent the most, $10.00. ' +
        'The workspace budget will be reached on 2026-12-20. The budget for wf_1 was reached this month. ' +
        '2 spend flags are waiting to be reviewed. Repair calls in wf_5 cost $5.00; check its schema and prompt. ' +
        'Repair calls in wf_4 cost $4.00; check its schema and prompt.',
    );
  });

  it('REQ-599: the summary states the change against the week before, and says when nothing needs a change', () => {
    const out = computeInsights({
      asOf: AS_OF,
      week: week({
        weekMicros: '8500000',
        priorMicros: '11000000',
        workflows: [wf('wf_a', { weekMicros: '7500000' })],
      }),
      budgets: [],
      openAnomalies: 0,
    });
    expect(out.changePct).toBe(-23);
    expect(out.summary).toBe(
      'AI spend from 2026-11-23 to 2026-11-29 was $8.50. That is down 23% from $11.00 the week before. ' +
        'wf_a spent the most, $7.50. Nothing needs a change this week.',
    );
    const quiet = computeInsights({ asOf: AS_OF, week: week(), budgets: [], openAnomalies: null });
    expect(quiet.summary).toBe(
      'AI spend from 2026-11-23 to 2026-11-29 was $0.00. Nothing needs a change this week.',
    );
  });
});
