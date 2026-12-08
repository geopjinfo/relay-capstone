// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor } from '@testing-library/react';
import type { AiSpend } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSpendCapped, runSpendParams } from '../../src/app/ai-usage.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { openRun, renderConsole, renderSignedIn } from '../support/render.js';

const NOW = new Date('2026-12-06T12:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const CREATED = '2026-12-06T11:00:00.000000Z';
const run = runOf('wf_slow_fulfillment', {
  status: 'succeeded',
  ai_tokens_used: 41,
  created_at: CREATED,
});
const zero = {
  calls: 0,
  prompt_tokens: 0,
  completion_tokens: 0,
  cost_micros: '0',
  unpriced_calls: 0,
  cache_hits: 0,
};
const spendOf = (total: AiSpend['total']): AiSpend => ({
  from: CREATED,
  to: '2026-12-06T12:00:00.000000Z',
  total,
  workflows: [],
  runs: [],
});

const flags = (profile: string, value: boolean): Response =>
  json(200, {
    profile,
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
const ON: Record<string, Responder> = { 'GET /ops/flags': () => flags('production', true) };
const SPEND = `GET /stats/ai-spend?runId=run_1&from=${encodeURIComponent(CREATED)}`;
const spendCalls = (calls: { path: string }[]) =>
  calls.map((c) => c.path).filter((p) => p.startsWith('/stats/ai-spend'));
const costOf = () => screen.getByText('AI cost').nextElementSibling;

describe('REQ-418: AI cost on the run page', () => {
  it('REQ-418: a run that used tokens shows its booked cost beside them', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...ON,
        'GET /runs/run_1': () => json(200, run),
        [SPEND]: () =>
          json(
            200,
            spendOf({
              ...zero,
              calls: 2,
              prompt_tokens: 30,
              completion_tokens: 11,
              cost_micros: '12300',
            }),
          ),
      },
    });
    await openRun('run_1');
    await waitFor(() => {
      expect(costOf()).toHaveTextContent('$0.0123');
    });
    expect(spendCalls(calls)).toEqual([SPEND.slice(4)]);
  });

  it('REQ-418: unpriced calls and a run the ledger never booked say so', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...ON,
        'GET /runs/run_1': () => json(200, run),
        [SPEND]: () =>
          json(200, spendOf({ ...zero, calls: 2, cost_micros: '5000', unpriced_calls: 1 })),
      },
    });
    await openRun('run_1');
    await waitFor(() => {
      expect(costOf()).toHaveTextContent('$0.005 (1 unpriced)');
    });
  });

  it('REQ-418: a run with tokens but no booked calls shows not booked', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...ON,
        'GET /runs/run_1': () => json(200, run),
        [SPEND]: () => json(200, spendOf(zero)),
      },
    });
    await openRun('run_1');
    await waitFor(() => {
      expect(costOf()).toHaveTextContent('not booked');
    });
  });

  it('REQ-418: a failed read shows unknown with no banner', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...ON,
        'GET /runs/run_1': () => json(200, run),
        [SPEND]: () => apiError(500, 'internal_error', 'Internal error'),
      },
    });
    await openRun('run_1');
    await waitFor(() => {
      expect(costOf()).toHaveTextContent('unknown');
    });
    expect(screen.queryByText('Internal error')).not.toBeInTheDocument();
  });

  it('REQ-418: the cost is read again when the polled run uses more tokens, and only then', async () => {
    let tokens = 20;
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...ON,
        'GET /runs/run_1': () => {
          const body = { ...run, status: 'running' as const, ai_tokens_used: tokens };
          tokens = 41;
          return json(200, body);
        },
        [SPEND]: () => json(200, spendOf({ ...zero, calls: 1, cost_micros: '1000' })),
      },
    });
    await openRun('run_1');
    await waitFor(
      () => {
        expect(calls.filter((c) => c.path === '/runs/run_1').length).toBeGreaterThanOrEqual(3);
      },
      { timeout: 8000 },
    );
    expect(spendCalls(calls)).toEqual([SPEND.slice(4), SPEND.slice(4)]);
  }, 10_000);

  it('REQ-418: an old run says its cost covers its first 31 days', async () => {
    const created = '2026-10-01T00:00:00.000000Z';
    const path = `GET /stats/ai-spend?runId=run_1&from=${encodeURIComponent(created)}&to=${encodeURIComponent('2026-11-01T00:00:00.000Z')}`;
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...ON,
        'GET /runs/run_1': () => json(200, { ...run, created_at: created }),
        [path]: () => json(200, spendOf({ ...zero, calls: 1, cost_micros: '2500000' })),
      },
    });
    await openRun('run_1');
    await waitFor(() => {
      expect(costOf()).toHaveTextContent('$2.50, first 31 days');
    });
  });

  it('REQ-418: the run ending reads the cost once more, for a last call the api clock missed', async () => {
    let polls = 0;
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...ON,
        'GET /runs/run_1': () => {
          polls += 1;
          return json(
            200,
            polls === 1
              ? { ...run, status: 'running' as const, finished_at: null }
              : { ...run, finished_at: '2026-12-06T11:30:00.000000Z' },
          );
        },
        [SPEND]: () => json(200, spendOf({ ...zero, calls: 1, cost_micros: '1000' })),
      },
    });
    await openRun('run_1');
    await waitFor(
      () => {
        expect(spendCalls(calls)).toEqual([SPEND.slice(4), SPEND.slice(4)]);
      },
      { timeout: 8000 },
    );
  }, 10_000);

  it.each([
    ['production with the flag off', () => flags('production', false), run],
    ['graded', () => flags('graded', true), run],
    ['a run with no tokens', () => flags('production', true), { ...run, ai_tokens_used: 0 }],
  ])('REQ-418: %s shows no cost and makes no call', async (_name, flag, shown) => {
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /ops/flags': flag, 'GET /runs/run_1': () => json(200, shown) },
    });
    await openRun('run_1');
    await screen.findByText('AI tokens');
    expect(screen.queryByText('AI cost')).not.toBeInTheDocument();
    expect(spendCalls(calls)).toEqual([]);
  });

  it('REQ-418: a token tab shows no cost and makes no call', async () => {
    const { calls } = renderConsole({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, run) },
    });
    await screen.findByText('AI tokens');
    expect(screen.queryByText('AI cost')).not.toBeInTheDocument();
    expect(spendCalls(calls)).toEqual([]);
  });

  it('REQ-418: the window starts at the run and ends at the api clock, or 31 days on for an old run', () => {
    const now = NOW.getTime();
    expect(runSpendParams({ run_id: 'run_1', created_at: CREATED }, now).toString()).toBe(
      `runId=run_1&from=${encodeURIComponent(CREATED)}`,
    );
    const old = runSpendParams({ run_id: 'run_1', created_at: '2026-10-01T00:00:00.123456Z' }, now);
    expect(old.get('from')).toBe('2026-10-01T00:00:00.123456Z');
    expect(old.get('to')).toBe('2026-11-01T00:00:00.123Z');
  });

  it('REQ-418: a capped window is labelled only when the run went on past it', () => {
    const created = '2026-10-01T00:00:00.000000Z';
    const capTo = { to: '2026-11-01T00:00:00.000Z' };
    expect(runSpendCapped({ created_at: created, finished_at: null }, capTo)).toBe(true);
    expect(
      runSpendCapped({ created_at: created, finished_at: '2026-11-05T00:00:00.000000Z' }, capTo),
    ).toBe(true);
    expect(
      runSpendCapped({ created_at: created, finished_at: '2026-10-02T00:00:00.000000Z' }, capTo),
    ).toBe(false);
    expect(
      runSpendCapped(
        { created_at: created, finished_at: null },
        { to: '2026-10-20T00:00:00.000Z' },
      ),
    ).toBe(false);
  });
});
