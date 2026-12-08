import { describe, expect, it } from 'vitest';
import type { AiInsights } from '@relay/contract';
import {
  checkWording,
  MAX_WORDED_CHARS,
  wordingFacts,
  wordingMessages,
} from '../../../src/lib/insight-wording.js';

// REQ-599 part three, D-1744: a worded summary keeps every figure the facts hold, and no other.

const insights: AiInsights = {
  from: '2026-11-30',
  to: '2026-12-06',
  week_micros: '12345678',
  prior_week_micros: '10000000',
  change_pct: 23,
  workflows: [
    {
      workflow_id: 'wf_pay2',
      week_micros: '9000000',
      prior_week_micros: '6000000',
      calls: 42,
      repair_micros: '4500000',
      top_model: 'gpt-4o',
    },
  ],
  open_anomalies: 1,
  suggestions: [
    {
      kind: 'cheaper_model',
      workflow_id: 'wf_pay2',
      model: 'gpt-4o',
      cheaper_model: 'mini-3',
      saving_micros: '8580000',
      link: '#/workflows/wf_pay2',
    },
    {
      kind: 'budget_change',
      workflow_id: null,
      status: 'will_hit',
      hit_on: '2026-12-20',
      link: '#/ai/usage',
    },
  ],
  summary: { text: 'template', source: 'template' },
};

const GOOD =
  'AI spend for 2026-11-30 to 2026-12-06 was $12.35, up 23% on $10.00 the week before. wf_pay2 spent the most, $9.00 over 42 calls on gpt-4o, and would have cost $8.58 less on mini-3. The workspace budget will be reached on 2026-12-20, and 1 spend flag waits for review.';

describe('insight wording check', () => {
  it('REQ-599: keeps a plain paragraph whose every figure is in the facts, ids and model names aside', () => {
    expect(checkWording(insights, `  ${GOOD}\n`)).toEqual({ ok: true, text: GOOD });
    // Thousands commas and a space after the dollar sign read as the same figure.
    const big = { ...insights, week_micros: '1234567890' };
    expect(checkWording(big, 'Spend was $ 1,234.57 this week.')).toMatchObject({ ok: true });
  });

  it('REQ-599: refuses a figure the facts do not hold, even one hidden next to a name', () => {
    for (const text of [
      GOOD.replace('$8.58', '$8.60'),
      GOOD.replace('23%', '24%'),
      GOOD.replace('42 calls', '43 calls'),
      GOOD.replace('2026-12-20', '2026-12-21'),
      `${GOOD} That is 4 times more than last month.`,
      `${GOOD} Cutting it would save 50%.`,
      // Digits FIGURE can't read: full-width, Arabic-Indic, superscript.
      `${GOOD} Next week it will be $９９.００.`,
      `${GOOD} Prices fall by ٥٠٪.`,
      `${GOOD} Save ¹⁰⁰ dollars.`,
      // A figure glued to a name is still a figure once the name is taken out.
      GOOD.replace('wf_pay2 spent', 'wf_pay2 7 spent'),
    ]) {
      expect(checkWording(insights, text), text).toEqual({ ok: false, reason: 'unknown_figure' });
    }
  });

  it('REQ-599: refuses an empty, overlong or marked-up answer, or one without the week spend', () => {
    expect(checkWording(insights, '  ')).toEqual({ ok: false, reason: 'empty' });
    expect(checkWording(insights, `$12.35 ${'a'.repeat(MAX_WORDED_CHARS)}`)).toEqual({
      ok: false,
      reason: 'too_long',
    });
    for (const text of [
      `${GOOD} See https://evil.example for more.`,
      `**${GOOD}**`,
      `${GOOD} <b>now</b>`,
      `${GOOD} [docs](x)`,
      `${GOOD} See evil.example/x now.`,
      `${GOOD} Ask at billing.com today.`,
    ]) {
      expect(checkWording(insights, text), text).toEqual({ ok: false, reason: 'markup' });
    }
    for (const text of [
      `${GOOD} Costs could rise fifty percent.`,
      `${GOOD} That is double.`,
      `${GOOD} Spend rose tenfold.`,
      `${GOOD} It could fall by a third.`,
      `${GOOD} Repairs cost zero last month.`,
    ]) {
      expect(checkWording(insights, text), text).toEqual({ ok: false, reason: 'number_word' });
    }
    // A workflow id is free text: one holding a link or a figure word is checked like any text.
    const named = {
      ...insights,
      workflows: insights.workflows.map((w) => ({
        ...w,
        workflow_id: 'cut 90% at https://x.example',
      })),
    };
    expect(checkWording(named, `${GOOD} cut 90% at https://x.example`)).toEqual({
      ok: false,
      reason: 'markup',
    });
    // A number word in the workspace's own name is not the model's figure.
    const twoStep = {
      ...insights,
      workflows: insights.workflows.map((w) => ({ ...w, workflow_id: 'two-step-checkout' })),
    };
    expect(checkWording(twoStep, `${GOOD} two-step-checkout ran as usual.`)).toMatchObject({
      ok: true,
    });
    expect(checkWording(insights, 'Spend went up 23% this week.')).toEqual({
      ok: false,
      reason: 'missing_spend',
    });
  });

  it('REQ-599: hands the model formatted facts only, never the raw micros or links', () => {
    const facts = JSON.stringify(wordingFacts(insights));
    expect(facts).toContain('"spend":"$12.35"');
    expect(facts).not.toContain('12345678');
    expect(facts).not.toContain('#/');
    const [system, user] = wordingMessages(insights);
    expect(system?.role).toBe('system');
    expect(user?.content).toBe(facts);
  });
});
