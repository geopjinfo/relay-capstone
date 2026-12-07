import { describe, expect, it } from 'vitest';
import {
  bandText,
  budgetName,
  budgetOutlookText,
  budgetsByUrgency,
  formatDay,
  type ForecastBudget,
} from '../../../src/app/ai-forecast.js';

const budget = (over: Partial<ForecastBudget>): ForecastBudget => ({
  scope: 'workflow',
  workflow_id: 'wf_a',
  limit_micros: '1000000',
  spent_micros: '0',
  status: 'within',
  hit_on: null,
  ...over,
});

describe('REQ-429: forecast wording', () => {
  it('REQ-429: names days in UTC, so no time zone moves them', () => {
    expect(formatDay('2026-11-30')).toBe('Nov 30');
    expect(formatDay('2027-01-01')).toBe('Jan 1');
  });

  it('REQ-429: says what each budget status means, with its day', () => {
    expect(budgetOutlookText(budget({ status: 'hit', hit_on: '2026-11-11' }))).toBe(
      'Reached on Nov 11.',
    );
    expect(budgetOutlookText(budget({ status: 'will_hit', hit_on: '2026-11-25' }))).toBe(
      'Projected to be reached on Nov 25.',
    );
    expect(budgetOutlookText(budget({}))).toBe('Projected to stay within it this month.');
    expect(budgetOutlookText(budget({ status: 'not_enough_history' }))).toBe(
      'Not enough history to project yet.',
    );
    expect(budgetName(budget({ scope: 'workspace', workflow_id: '' }))).toBe('Workspace budget');
    expect(budgetName(budget({}))).toBe('Budget for wf_a');
  });

  it('REQ-429: a reached or projected budget with no day still reads, rather than throw', () => {
    expect(budgetOutlookText(budget({ status: 'hit', hit_on: null }))).toBe('Reached this month.');
    expect(budgetOutlookText(budget({ status: 'will_hit', hit_on: null }))).toBe(
      'Projected to be reached this month.',
    );
  });

  it('REQ-429: lists reached budgets first, then the soonest to be reached', () => {
    const order = budgetsByUrgency([
      budget({ workflow_id: 'within' }),
      budget({ workflow_id: 'late', status: 'will_hit', hit_on: '2026-11-28' }),
      budget({ workflow_id: 'hit', status: 'hit', hit_on: '2026-11-03' }),
      budget({ workflow_id: 'soon', status: 'will_hit', hit_on: '2026-11-21' }),
      budget({ workflow_id: 'short', status: 'not_enough_history' }),
    ]).map((b) => b.workflow_id);
    expect(order).toEqual(['hit', 'soon', 'late', 'within', 'short']);
  });

  it('REQ-429: gives a range only when there is a projection', () => {
    const f = {
      month_to_date_micros: '100',
      projected_micros: '1500000',
      low_micros: '1200000',
      high_micros: '1800000',
    };
    expect(bandText(f)).toBe('$1.20 to $1.80');
    expect(bandText({ ...f, projected_micros: null, low_micros: null, high_micros: null })).toBe(
      null,
    );
  });
});
