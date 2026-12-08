// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AiInsightDigestList, AiInsights, AiSpend } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

// REQ-599 part four, D-1743: last week's insights and the weekly digests on #/ai/usage.

const NOW = new Date('2026-12-09T10:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const flag = (name: string) => ({
  name,
  value: true,
  source: 'env',
  graded: 'forced_off',
  description: name,
});
const flags = (insights: boolean): Response =>
  json(200, {
    profile: 'production',
    flags: [flag('RELAY_COST_LEDGER'), ...(insights ? [flag('RELAY_AI_INSIGHTS')] : [])],
  });

const insights: AiInsights = {
  from: '2026-11-30',
  to: '2026-12-06',
  week_micros: '12340000',
  prior_week_micros: '10000000',
  change_pct: 23,
  workflows: [],
  open_anomalies: 2,
  suggestions: [
    {
      kind: 'budget_change',
      workflow_id: 'wf_a',
      status: 'will_hit',
      hit_on: '2026-12-20',
      link: '#/ai/usage',
    },
    { kind: 'review_anomalies', count: 2, link: '#/ai/usage' },
    {
      kind: 'cheaper_model',
      workflow_id: 'wf_a',
      model: 'big',
      cheaper_model: 'small',
      saving_micros: '8580000',
      // The panel builds its own links; a link from the body is never followed.
      link: 'https://evil.example/',
    },
    { kind: 'cap_repair_calls', workflow_id: 'wf_b', saving_micros: '4500000', link: '#/x' },
  ],
  summary: { text: 'AI spend from 2026-11-30 to 2026-12-06 was $12.34.', source: 'template' },
};

const digests: AiInsightDigestList = {
  digests: [
    {
      id: `aid_${'a'.repeat(32)}`,
      from: '2026-11-30',
      to: '2026-12-06',
      created_at: '2026-12-07T00:01:00.000Z',
      insights,
    },
    {
      id: `aid_${'b'.repeat(32)}`,
      from: '2026-11-23',
      to: '2026-11-29',
      created_at: '2026-11-30T00:01:00.000Z',
      insights: { ...insights, week_micros: '10000000', change_pct: null, suggestions: [] },
    },
    ...(
      [
        ['c', '2026-11-16', '2026-11-22', -40],
        ['d', '2026-11-09', '2026-11-15', 0],
      ] as const
    ).map(([c, from, to, pct]) => ({
      id: `aid_${c.repeat(32)}`,
      from,
      to,
      created_at: '2026-11-23T00:01:00.000Z',
      insights: { ...insights, week_micros: '10000000', change_pct: pct, suggestions: [] },
    })),
  ],
};

const noSpend: AiSpend = {
  from: '2026-11-09T10:00:00.000Z',
  to: NOW.toISOString(),
  total: {
    calls: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    cost_micros: '0',
    unpriced_calls: 0,
    cache_hits: 0,
  },
  workflows: [],
  runs: [],
};
const MONTH = `GET /stats/ai-spend?from=${encodeURIComponent(
  new Date(NOW.getTime() - 30 * 86_400_000).toISOString(),
)}`;
const INSIGHTS = 'GET /ai/insights';
const DIGESTS = 'GET /ai/insights/digests';
const page = (over: Record<string, Responder> = {}): Record<string, Responder> => ({
  'GET /ops/flags': () => flags(true),
  [MONTH]: () => json(200, noSpend),
  'GET /stats/ai-spend/forecast': () => apiError(500, 'internal_error', 'Internal error'),
  [INSIGHTS]: () => json(200, insights),
  [DIGESTS]: () => json(200, digests),
  ...over,
});

describe('REQ-599: spend insights on the usage page', () => {
  it('REQ-599: shows last week against the week before, the summary, and each suggestion with its own link', async () => {
    renderSignedIn({ hash: '#/ai/usage', routes: page() });
    const section = await screen.findByRole('region', { name: 'Last week, UTC' });
    const spent = await within(section).findByText('Spent Nov 30 to Dec 6');
    expect(spent.parentElement).toHaveTextContent('$12.34');
    expect(spent.parentElement).toHaveTextContent('Up 23% from $10.00 the week before.');
    expect(section).toHaveTextContent('AI spend from 2026-11-30 to 2026-12-06 was $12.34.');
    const list = within(section).getByRole('list', { name: 'Suggestions for last week' });
    const [budget, flagsItem, cheaper, repair] = within(list).getAllByRole('listitem');
    if (!budget || !flagsItem || !cheaper || !repair) throw new Error('four suggestions expected');
    const items = [budget, flagsItem, cheaper, repair];
    expect(items.map((li) => li.textContent)).toEqual([
      'The budget for wf_a is projected to be reached on Dec 20. Review it before then. Open AI budgets',
      '2 spend flags are waiting to be reviewed.',
      "wf_a would have cost up to $8.58 less on small than on big, at last week's tokens. Open wf_a",
      'Repair calls in wf_b cost $4.50 last week. A tighter output schema or prompt could save most of it. Open wf_b',
    ]);
    expect(within(budget).getByRole('link')).toHaveAttribute('href', '#/settings/admin/ai');
    expect(within(cheaper).getByRole('link')).toHaveAttribute('href', '#/workflows/wf_a');
    expect(within(list).queryByRole('link', { name: /evil/ })).toBeNull();
    for (const a of within(list).getAllByRole('link'))
      expect(a.getAttribute('href')).toMatch(/^#\//);

    const past = screen.getByRole('region', { name: 'Past weeks, UTC' });
    const rows = await within(past).findAllByRole('row');
    expect(rows.slice(1).map((r) => r.textContent)).toEqual([
      'Nov 30 to Dec 6$12.34+23%4',
      'Nov 23 to Nov 29$10.00No spend before0',
      'Nov 16 to Nov 22$10.00-40%0',
      'Nov 9 to Nov 15$10.000%0',
    ]);
    expect(await axeViolations(section)).toEqual([]);
  });

  it('REQ-599: says when there are no suggestions and no digest yet', async () => {
    renderSignedIn({
      hash: '#/ai/usage',
      routes: page({
        [INSIGHTS]: () => json(200, { ...insights, suggestions: [], change_pct: null }),
        [DIGESTS]: () => json(200, { digests: [] }),
      }),
    });
    const section = await screen.findByRole('region', { name: 'Last week, UTC' });
    expect(await within(section).findByText('No suggestions for last week.')).toBeInTheDocument();
    expect(section).toHaveTextContent('Nothing was spent the week before.');
    expect(
      await within(screen.getByRole('region', { name: 'Past weeks, UTC' })).findByText(
        'No weekly digest yet. The first comes after a whole week, Monday to Sunday in UTC.',
      ),
    ).toBeInTheDocument();
  });

  it('REQ-599: a failed read says so with a retry for that part, and leaves the rest of the page', async () => {
    let fail = true;
    renderSignedIn({
      hash: '#/ai/usage',
      routes: page({
        [INSIGHTS]: () =>
          fail ? apiError(500, 'internal_error', 'Internal error') : json(200, insights),
      }),
    });
    expect(await screen.findByText("Last week's insights couldn't load.")).toBeInTheDocument();
    expect(await screen.findByText('No AI spend in this window')).toBeInTheDocument();
    const past = screen.getByRole('region', { name: 'Past weeks, UTC' });
    expect(await within(past).findAllByRole('row')).toHaveLength(5);
    expect(screen.queryByRole('alert')).toBeNull();
    fail = false;
    const section = screen.getByRole('region', { name: 'Last week, UTC' });
    await userEvent.click(within(section).getByRole('button', { name: 'Retry last week' }));
    expect(await screen.findByText('Spent Nov 30 to Dec 6')).toBeInTheDocument();
  });

  it('REQ-599: a failed digest read retries on its own and leaves last week in place', async () => {
    let fail = true;
    const { calls } = renderSignedIn({
      hash: '#/ai/usage',
      routes: page({
        [DIGESTS]: () =>
          fail ? apiError(500, 'internal_error', 'Internal error') : json(200, digests),
      }),
    });
    expect(await screen.findByText("Past weeks couldn't load.")).toBeInTheDocument();
    expect(await screen.findByText('Spent Nov 30 to Dec 6')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry past weeks' }));
    const past = screen.getByRole('region', { name: 'Past weeks, UTC' });
    expect(await within(past).findAllByRole('row')).toHaveLength(5);
    // Last week was read once; only the failed part was read again.
    expect(calls.filter((c) => c.path === '/ai/insights')).toHaveLength(1);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-599: makes no insights call with the flag off', async () => {
    const { calls } = renderSignedIn({
      hash: '#/ai/usage',
      routes: page({ 'GET /ops/flags': () => flags(false) }),
    });
    expect(await screen.findByText('No AI spend in this window')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Last week, UTC' })).toBeNull();
    expect(calls.some((c) => c.path.startsWith('/ai/insights'))).toBe(false);
  });
});
