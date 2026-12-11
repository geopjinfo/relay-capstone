// @vitest-environment jsdom
import '../support/dom.js';
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AiSpend, AiSpendForecast } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const NOW = new Date('2026-11-20T10:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const flags = (value: boolean): Response =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_COST_LEDGER',
        value,
        source: 'env',
        graded: 'forced_off',
        description: 'ledger',
      },
    ],
  });

const series = (
  mtd: string,
  projected: string | null,
  low: string | null,
  high: string | null,
) => ({
  month_to_date_micros: mtd,
  projected_micros: projected,
  low_micros: low,
  high_micros: high,
});

const forecast: AiSpendForecast = {
  as_of: NOW.toISOString(),
  month_start: '2026-11-01',
  month_end: '2026-11-30',
  history_days: 28,
  total: series('117400', '177000', '166320', '187680'),
  workflows: [
    { workflow_id: 'wf_b', ...series('98000', '147000', '137000', '157000') },
    { workflow_id: 'wf_a', ...series('19400', '30000', '30000', '30000') },
  ],
  models: [{ model: 'mini', ...series('98000', '147000', '137000', '157000') }],
  budgets: [
    {
      scope: 'workspace',
      workflow_id: '',
      limit_micros: '1000000000',
      spent_micros: '117400',
      status: 'within',
      hit_on: null,
    },
    {
      scope: 'workflow',
      workflow_id: 'wf_a',
      limit_micros: '25000',
      spent_micros: '19400',
      status: 'will_hit',
      hit_on: '2026-11-25',
    },
    {
      scope: 'workflow',
      workflow_id: 'wf_b',
      limit_micros: '50000',
      spent_micros: '98000',
      status: 'hit',
      hit_on: '2026-11-11',
    },
  ],
};

const FORECAST = 'GET /stats/ai-spend/forecast';
const zero = {
  calls: 0,
  prompt_tokens: 0,
  completion_tokens: 0,
  cost_micros: '0',
  unpriced_calls: 0,
  cache_hits: 0,
};
const noSpend: AiSpend = {
  from: '2026-10-21T10:00:00.000Z',
  to: NOW.toISOString(),
  total: zero,
  workflows: [],
  runs: [],
};
const MONTH = `GET /stats/ai-spend?from=${encodeURIComponent(
  new Date(NOW.getTime() - 30 * 86_400_000).toISOString(),
)}`;
const usage = (over: Record<string, Responder> = {}): Record<string, Responder> => ({
  'GET /ops/flags': () => flags(true),
  [MONTH]: () => json(200, noSpend),
  [FORECAST]: () => json(200, forecast),
  ...over,
});
const forecastCalls = (calls: Recorded[]) =>
  calls.filter((c) => c.path === '/stats/ai-spend/forecast');

const HIT_B =
  ' AI steps in wf_b now stop before calling the model (ai_budget_exceeded), and their runs fail. Open wf_b';
const WILL_A =
  ' Once it is reached, AI steps in wf_a stop before calling the model (ai_budget_exceeded), and their runs fail. Open wf_a';

describe('REQ-429: spend forecast panels', () => {
  it('REQ-429, REQ-417: a budget that needs a look says what stops and links to the workflow over it', async () => {
    renderSignedIn({ hash: '#/ai/usage', routes: usage() });
    const section = await screen.findByRole('region', { name: 'This month, UTC' });
    const budgets = await within(section).findByRole('list', { name: 'Budgets this month' });
    expect(within(budgets).getByRole('link', { name: 'Open wf_b' })).toHaveAttribute(
      'href',
      '#/workflows/wf_b',
    );
    expect(within(budgets).getByRole('link', { name: 'Open wf_a' })).toHaveAttribute(
      'href',
      '#/workflows/wf_a',
    );
    // Within budget: nothing to act on, so no line and no link.
    const workspace = within(budgets).getByText('Workspace budget').closest('li');
    expect(workspace).not.toBeNull();
    expect(within(workspace ?? document.body).queryByRole('link')).toBeNull();
    expect(workspace).not.toHaveTextContent('ai_budget_exceeded');
  });

  it('REQ-429: the usage page shows month to date, the projection with its range, and budgets', async () => {
    renderSignedIn({ hash: '#/ai/usage', routes: usage() });
    const section = await screen.findByRole('region', { name: 'This month, UTC' });
    const spent = await within(section).findByText('Spent this month');
    expect(spent.parentElement).toHaveTextContent('$0.1174');
    const projected = within(section).getByText('Projected by Nov 30');
    expect(projected.parentElement).toHaveTextContent('$0.177');
    expect(projected.parentElement).toHaveTextContent('Likely $0.16632 to $0.18768.');
    const budgets = within(section).getByRole('list', { name: 'Budgets this month' });
    // Reached first, then the soonest to be reached.
    expect(
      within(budgets)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'Budget for wf_b ($0.098 of $0.05): Reached on Nov 11.' + HIT_B,
      'Budget for wf_a ($0.0194 of $0.025): Projected to be reached on Nov 25.' + WILL_A,
      'Workspace budget ($0.1174 of $1000.00): Projected to stay within it this month.',
    ]);
    const byWorkflow = within(section).getByRole('table', {
      name: 'Month-end forecast by workflow, top 10',
    });
    expect(within(byWorkflow).getByRole('link', { name: 'wf_b' })).toHaveAttribute(
      'href',
      '#/workflows/wf_b',
    );
    expect(
      within(section).getByRole('table', {
        name: 'Month-end forecast by model that answered, top 10',
      }),
    ).toHaveTextContent('mini');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-429: under 7 days of history it shows month to date and says why there is no projection', async () => {
    const early: AiSpendForecast = {
      ...forecast,
      history_days: 3,
      total: series('5000', null, null, null),
      workflows: [],
      models: [],
      budgets: [],
    };
    renderSignedIn({ hash: '#/ai/usage', routes: usage({ [FORECAST]: () => json(200, early) }) });
    const projected = await screen.findByText('Projected by Nov 30');
    expect(projected.parentElement).toHaveTextContent('Not enough history');
    expect(projected.parentElement).toHaveTextContent('3 of 7 days of history so far.');
    expect(screen.queryByRole('list', { name: 'Budgets this month' })).toBeNull();
    // The method line matches what the api learned from, not a fixed 28 days.
    const section = screen.getByRole('region', { name: 'This month, UTC' });
    expect(section).toHaveTextContent('A projection needs 7 days of history; there are 3 so far.');
    expect(section).not.toHaveTextContent('28 days');
    expect(await axeViolations(section)).toEqual([]);
  });

  it('REQ-429: a failed forecast read says so with a retry, and leaves the rest of the page', async () => {
    let fail = true;
    const { calls } = renderSignedIn({
      hash: '#/ai/usage',
      routes: usage({
        [FORECAST]: () =>
          fail ? apiError(500, 'internal_error', 'Internal error') : json(200, forecast),
      }),
    });
    expect(await screen.findByText("The month's forecast couldn't load.")).toBeInTheDocument();
    expect(await screen.findByText('No AI spend in this window')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(await axeViolations(screen.getByRole('region', { name: 'This month, UTC' }))).toEqual(
      [],
    );
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry the forecast' }));
    expect(await screen.findByText('Spent this month')).toBeInTheDocument();
    expect(forecastCalls(calls).length).toBeGreaterThanOrEqual(2);
  });

  it('REQ-429: the overview shows the month and only the budgets that need a look', async () => {
    renderSignedIn({
      hash: '',
      routes: {
        'GET /ops/flags': () => flags(true),
        [FORECAST]: () => json(200, forecast),
      },
    });
    const section = await screen.findByRole('region', { name: 'AI spend this month' });
    expect(await within(section).findByText('Spent this month')).toBeInTheDocument();
    const items = within(section)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items).toEqual([
      'Budget for wf_b ($0.098 of $0.05): Reached on Nov 11.' + HIT_B,
      'Budget for wf_a ($0.0194 of $0.025): Projected to be reached on Nov 25.' + WILL_A,
    ]);
    expect(within(section).getByRole('link', { name: 'See AI usage' })).toHaveAttribute(
      'href',
      '#/ai/usage',
    );
  });

  it('REQ-429: with the ledger off the overview neither shows nor reads the forecast', async () => {
    const { calls } = renderSignedIn({
      hash: '',
      routes: { 'GET /ops/flags': () => flags(false), [FORECAST]: () => json(200, forecast) },
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeDefined();
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/ops/flags')).toBe(true);
    });
    expect(screen.queryByRole('region', { name: 'AI spend this month' })).toBeNull();
    expect(forecastCalls(calls)).toEqual([]);
  });

  it('REQ-429: the method line names the days of history the projection used', async () => {
    const young: AiSpendForecast = { ...forecast, history_days: 10 };
    renderSignedIn({ hash: '#/ai/usage', routes: usage({ [FORECAST]: () => json(200, young) }) });
    const section = await screen.findByRole('region', { name: 'This month, UTC' });
    await within(section).findByText('Spent this month');
    expect(section).toHaveTextContent(
      'Each day left is expected to cost what that weekday averaged over the last 10 days.',
    );
  });

  it('REQ-429: lists the top 10 workflows and models and leaves the rest to the api', async () => {
    const many: AiSpendForecast = {
      ...forecast,
      workflows: Array.from({ length: 12 }, (_, i) => ({
        workflow_id: `wf_${String(i).padStart(2, '0')}`,
        ...series('100', '200', '200', '200'),
      })),
      models: Array.from({ length: 11 }, (_, i) => ({
        model: `model_${String(i).padStart(2, '0')}`,
        ...series('100', '200', '200', '200'),
      })),
    };
    renderSignedIn({ hash: '#/ai/usage', routes: usage({ [FORECAST]: () => json(200, many) }) });
    const byWorkflow = await screen.findByRole('table', {
      name: 'Month-end forecast by workflow, top 10',
    });
    // A header row plus ten.
    expect(within(byWorkflow).getAllByRole('row')).toHaveLength(11);
    expect(within(byWorkflow).queryByText('wf_10')).toBeNull();
    const byModel = screen.getByRole('table', {
      name: 'Month-end forecast by model that answered, top 10',
    });
    expect(within(byModel).getAllByRole('row')).toHaveLength(11);
    expect(within(byModel).queryByText('model_10')).toBeNull();
  });

  it('REQ-429: reads the forecast once and keeps it when the window changes or the page is left', async () => {
    const { calls } = renderSignedIn({ hash: '#/ai/usage', routes: usage() });
    const section = await screen.findByRole('region', { name: 'This month, UTC' });
    await within(section).findByText('Spent this month');
    await userEvent.click(
      within(screen.getByRole('group', { name: 'Window' })).getByRole('button', { name: '7d' }),
    );
    await waitFor(() => {
      expect(window.location.hash).toContain('range=7d');
    });
    expect(screen.getByRole('region', { name: 'This month, UTC' })).toHaveTextContent(
      'Spent this month',
    );
    // Back to the overview within the minute: it shares the read instead of asking again.
    window.location.hash = '';
    const summary = await screen.findByRole('region', { name: 'AI spend this month' });
    expect(within(summary).getByText('Spent this month')).toBeInTheDocument();
    // TanStack Query refetches on its focus manager, not on a window focus event.
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    act(() => {
      focusManager.setFocused(undefined);
    });
    expect(forecastCalls(calls)).toHaveLength(1);
  });

  it('REQ-429: a failed overview read says so with a retry and leaves the overview in place', async () => {
    let fail = true;
    const { calls } = renderSignedIn({
      hash: '',
      routes: {
        'GET /ops/flags': () => flags(true),
        [FORECAST]: () =>
          fail ? apiError(500, 'internal_error', 'Internal error') : json(200, forecast),
      },
    });
    const section = await screen.findByRole('region', { name: 'AI spend this month' });
    expect(await within(section).findByText("The month's forecast couldn't load.")).toBeDefined();
    expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeDefined();
    // The overview's other panels read routes this test doesn't fake; only this one is checked.
    expect(within(section).queryByRole('alert')).toBeNull();
    expect(await axeViolations(section)).toEqual([]);
    fail = false;
    await userEvent.click(within(section).getByRole('button', { name: 'Retry the forecast' }));
    expect(await within(section).findByText('Spent this month')).toBeInTheDocument();
    expect(forecastCalls(calls).length).toBeGreaterThanOrEqual(2);
  });

  it('REQ-429: the overview panel passes axe when loaded', async () => {
    renderSignedIn({
      hash: '',
      routes: { 'GET /ops/flags': () => flags(true), [FORECAST]: () => json(200, forecast) },
    });
    const section = await screen.findByRole('region', { name: 'AI spend this month' });
    await within(section).findByText('Spent this month');
    expect(await axeViolations(section)).toEqual([]);
  });

  it('REQ-429: off the production profile the overview neither shows nor reads the forecast', async () => {
    const { calls } = renderSignedIn({
      hash: '',
      routes: {
        'GET /ops/flags': () =>
          json(200, {
            profile: 'graded',
            flags: [
              {
                name: 'RELAY_COST_LEDGER',
                value: true,
                source: 'env',
                graded: 'forced_off',
                description: 'ledger',
              },
            ],
          }),
        [FORECAST]: () => json(200, forecast),
      },
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeDefined();
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/ops/flags')).toBe(true);
    });
    expect(screen.queryByRole('region', { name: 'AI spend this month' })).toBeNull();
    expect(forecastCalls(calls)).toEqual([]);
  });

  it('REQ-429: a token tab never reads the forecast', async () => {
    const { calls } = renderConsole({
      hash: '',
      routes: {
        'GET /ops/flags': () => flags(true),
        [FORECAST]: () => json(200, forecast),
        'GET /workflows': () => json(200, { workflows: [] }),
        'GET /runs': () => json(200, { runs: [], next_cursor: null }),
        'GET /approvals': () => json(200, { approvals: [], next_cursor: null }),
      },
    });
    expect(await screen.findByRole('heading', { level: 1 })).toBeDefined();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('region', { name: 'AI spend this month' })).toBeNull();
    expect(forecastCalls(calls)).toEqual([]);
  });

  it('REQ-418: the page leads with the month in one sentence and frames each part in a titled panel', async () => {
    renderSignedIn({ hash: '#/ai/usage', routes: usage() });
    const lead = await screen.findByText('AI spend is on track');
    expect(lead.closest('p')).toHaveTextContent(
      'AI spend is on track: $0.1174 so far, about $0 by Nov 30, under the $1000.00 budget.',
    );
    expect(screen.getByText('AI · Model calls, tokens and cost')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'This month, UTC' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Budgets and routes' })).toHaveAttribute(
      'href',
      '#/settings/admin/ai',
    );
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-418: a budget already reached turns the headline into a warning', async () => {
    const over: AiSpendForecast = {
      ...forecast,
      total: series('1200000000', '1500000000', null, null),
    };
    renderSignedIn({ hash: '#/ai/usage', routes: usage({ [FORECAST]: () => json(200, over) }) });
    const lead = await screen.findByText('AI spend has reached the budget');
    expect(lead.closest('p')).toHaveTextContent(
      'AI spend has reached the budget: $1200.00 so far against $1000.00.',
    );
  });
});
