import type { AiSpendForecast } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import {
  bandText,
  budgetName,
  budgetOutlookText,
  budgetsByUrgency,
  formatDay,
  leadText,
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

describe('REQ-418: the usage headline', () => {
  const forecast = (
    total: Partial<AiSpendForecast['total']>,
    limit: string | null,
    status: AiSpendForecast['budgets'][number]['status'] = 'within',
  ): AiSpendForecast => ({
    as_of: '2026-12-11T09:00:00.000Z',
    month_start: '2026-12-01',
    month_end: '2026-12-31',
    history_days: 28,
    total: {
      month_to_date_micros: '255900000',
      projected_micros: '828400000',
      low_micros: null,
      high_micros: null,
      ...total,
    },
    workflows: [],
    models: [],
    budgets:
      limit === null
        ? []
        : [
            {
              scope: 'workspace',
              workflow_id: '',
              limit_micros: limit,
              spent_micros: '0',
              status,
              hit_on: null,
            },
          ],
  });
  const sentence = (f: AiSpendForecast): string => {
    const l = leadText(f);
    return `${l.verdict}${l.rest} [${l.tone}]`;
  };

  it('REQ-418: says the month is on track, heading past or over the budget, rounding the projection', () => {
    expect(sentence(forecast({}, '900000000'))).toBe(
      'AI spend is on track: $255.90 so far, about $828 by Dec 31, under the $900.00 budget. [ok]',
    );
    expect(sentence(forecast({}, '800000000'))).toBe(
      'AI spend is heading past the budget: $255.90 so far, about $828 by Dec 31, against $800.00. [warn]',
    );
    expect(sentence(forecast({ month_to_date_micros: '800000000' }, '800000000'))).toBe(
      'AI spend has reached the budget: $800.00 so far against $800.00. [over]',
    );
  });

  it('REQ-418: a budget the api marks hit reads as reached, and a projection never goes under the spend so far', () => {
    expect(sentence(forecast({}, '900000000', 'hit'))).toBe(
      'AI spend has reached the budget: $255.90 so far against $900.00. [over]',
    );
    expect(sentence(forecast({ projected_micros: '100000000' }, '900000000'))).toBe(
      'AI spend is on track: $255.90 so far, about $256 by Dec 31, under the $900.00 budget. [ok]',
    );
  });

  it('REQ-418: with no budget or no projection yet it says only what it knows', () => {
    expect(sentence(forecast({}, null))).toBe(
      '$255.90 spent on AI this month, about $828 by Dec 31. [none]',
    );
    expect(sentence(forecast({ projected_micros: null }, null))).toBe(
      '$255.90 spent on AI this month. [none]',
    );
    expect(sentence(forecast({ projected_micros: null }, '900000000'))).toBe(
      '$255.90 spent on AI this month of the $900.00 budget. [none]',
    );
  });
});
