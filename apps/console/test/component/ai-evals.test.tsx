// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { EvalRun, EvalRunDetail, EvalSuite, EvalSuiteList } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderConsole, renderSignedIn } from '../support/render.js';
import { delta, heatLevel } from '../../src/routes/ai-eval-run.js';
import { displayedTenths, percent, runTarget } from '../../src/routes/ai-evals-parts.js';

// REQ-283 part three: #/ai/evals lists a workspace's eval suites, a suite's runs, and one run's
// scores, starts and cancels runs, and reads an unfinished run again until it ends.

afterEach(() => {
  vi.restoreAllMocks();
});

const RUN_ID = 'evr_11111111-2222-3333-4444-555555555555';
const NEW_ID = 'evr_99999999-2222-3333-4444-555555555555';
const AT = '2026-12-08T07:00:00.000000Z';

const summary = {
  name: 'triage',
  version: 2,
  model: null,
  case_count: 3,
  created_by: 'usr_1',
  created_at: AT,
};
const list: EvalSuiteList = { suites: [summary] };
const suite: EvalSuite = {
  ...summary,
  prompt: 'Classify: {{trigger.body.subject}}',
  prompt_sha256: 'c'.repeat(64),
  output_schema: { type: 'object' },
  cases: [],
};
const run = (over: Partial<EvalRun> = {}): EvalRun => ({
  id: RUN_ID,
  suite: 'triage',
  suite_version: 2,
  model: null,
  state: 'succeeded',
  cases_total: 3,
  error: null,
  created_by: 'usr_1',
  created_at: AT,
  started_at: AT,
  finished_at: AT,
  scheduled_for: null,
  route: null,
  route_version: null,
  ...over,
});
const detail = (over: Partial<EvalRunDetail> = {}): EvalRunDetail => ({
  ...run(),
  summary: {
    total: 3,
    done: 3,
    passed: 2,
    failed: 1,
    errored: 0,
    pass_rate: 2 / 3,
    confusion: [
      {
        field: 'category',
        labels: ['"billing"', '"bug"', null],
        counts: [
          [1, 0, 0],
          [1, 1, 0],
          [0, 0, 0],
        ],
      },
    ],
    tokens: { prompt: 300, completion: 30 },
    cost_micros: '1250',
    unpriced: 0,
    latency_ms: { p50: 120, p95: 300 },
  },
  results: [
    {
      case_id: 'refund',
      outcome: 'pass',
      output: { category: 'billing' },
      mismatched: [],
      error_code: null,
      model: 'luna',
      prompt_tokens: 100,
      completion_tokens: 10,
      cost_micros: '500',
      latency_ms: 120,
    },
    {
      case_id: 'crash',
      outcome: 'fail',
      output: { category: 'billing' },
      mismatched: ['category'],
      error_code: null,
      model: 'luna',
      prompt_tokens: 100,
      completion_tokens: 10,
      cost_micros: null,
      latency_ms: 300,
    },
  ],
  ...over,
});

const flags = (profile: string, value: boolean): Response =>
  json(200, {
    profile,
    flags: [
      {
        name: 'RELAY_EVAL_SUITES',
        value,
        source: 'env',
        graded: 'forced_off',
        description: 'evals',
      },
    ],
  });

const ON: Record<string, Responder> = {
  'GET /ops/flags': () => flags('production', true),
  'GET /ai/eval-suites': () => json(200, list),
  'GET /ai/eval-suites/triage': () => json(200, suite),
  'GET /ai/eval-runs?suite=triage': () => json(200, { runs: [run()] }),
  [`GET /ai/eval-runs/${RUN_ID}`]: () => json(200, detail()),
};
const evalCalls = (calls: Recorded[]) =>
  calls.map((c) => `${c.method} ${c.path}`).filter((p) => p.includes('/ai/eval'));
const mainNav = () => screen.getByRole('navigation', { name: 'Main' });
/** On the page itself, not in the live region that repeats the run's state line. */
const SHOWN = { ignore: 'script, style, [aria-live]' };
/** The console's one polite live region (REQ-253a). */
const live = () => {
  const region = document.querySelector('p[aria-live="polite"][aria-atomic="true"]');
  if (!(region instanceof HTMLElement)) throw new Error('no live region');
  return region;
};

describe('REQ-283: AI evals page', () => {
  it('REQ-283: a token tab gets no nav link and the page asks for a session, calling nothing', async () => {
    const { calls } = renderConsole({ hash: '#/ai/evals' });
    expect(
      await screen.findByText(
        "The AI evals page needs a signed-in session. A token tab can't open it.",
      ),
    ).toBeInTheDocument();
    expect(within(mainNav()).queryByRole('link', { name: 'Evals' })).not.toBeInTheDocument();
    expect(evalCalls(calls)).toEqual([]);
  });

  it.each([
    ['production with the flag off', flags('production', false)],
    ['graded', flags('graded', true)],
  ])(
    'REQ-283: %s shows the page as off, with its nav link marked Off and no call',
    async (_name, response) => {
      const { calls } = renderSignedIn({
        hash: '#/ai/evals',
        routes: { 'GET /ops/flags': () => response.clone() },
      });
      expect(
        await screen.findByText(
          'The AI evals page is off. It needs the production profile with RELAY_EVAL_SUITES on.',
        ),
      ).toBeInTheDocument();
      // Off still links the page (D-2350), marked, so it can be found.
      expect(
        await within(mainNav()).findByRole('link', { name: 'Evals, Off' }),
      ).toBeInTheDocument();
      expect(evalCalls(calls)).toEqual([]);
    },
  );

  it('REQ-283: with the flag on, the nav links the page and it lists the suites', async () => {
    renderSignedIn({ hash: '#/ai/evals', routes: ON });
    await pageHeading('AI evals');
    const link = await within(mainNav()).findByRole('link', { name: 'Evals' });
    expect(link).toHaveAttribute('href', '#/ai/evals');
    expect(link).toHaveAttribute('aria-current', 'page');
    const table = await screen.findByRole('table', { name: 'Eval suites' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('triage2default3');
    expect(within(table).getByRole('link', { name: 'triage' })).toHaveAttribute(
      'href',
      '#/ai/evals?suite=triage',
    );
  });

  it('REQ-500: a suite shows its schedule, and a scheduled run says so', async () => {
    renderSignedIn({
      hash: '#/ai/evals?suite=triage',
      routes: {
        ...ON,
        'GET /ai/eval-suites/triage/schedule': () =>
          json(200, {
            suite: 'triage',
            cron: '30 6 * * 1',
            timezone: 'Asia/Dubai',
            paused: false,
            next_fire_at: '2026-12-14T02:30:00.000Z',
            last_fired_at: null,
            last_run_id: null,
            created_by: 'usr_1',
            updated_at: AT,
          }),
        'GET /ai/eval-runs?suite=triage': () =>
          json(200, { runs: [run({ scheduled_for: '2026-12-07T02:30:00.000Z' })] }),
      },
    });
    const line = await screen.findByText(/^Scheduled/);
    expect(line).toHaveTextContent('Scheduled 30 6 * * 1 (Asia/Dubai), next');
    const runs = await screen.findByRole('table', { name: 'Runs, newest first' });
    expect(within(runs).getByText('by schedule')).toBeInTheDocument();
  });

  it('REQ-500: a run on a route shows the route and its pinned version instead of a model', async () => {
    renderSignedIn({
      hash: '#/ai/evals?suite=triage',
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () =>
          json(200, {
            runs: [
              run({ id: 'evr_00000000-0000-0000-0000-00000000000b', route: 'triage' }),
              run({ route: 'triage', route_version: 4 }),
            ],
          }),
      },
    });
    const runs = await screen.findByRole('table', { name: 'Runs, newest first' });
    const rows = within(runs).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('route triage');
    expect(rows[0]).not.toHaveTextContent('default');
    expect(rows[1]).toHaveTextContent('route triage v4');
  });

  it('REQ-500: runTarget names the route and version, else the model, else the fallback', () => {
    expect(runTarget({ model: null, route: null, route_version: null }, 'default')).toBe('default');
    expect(runTarget({ model: 'm', route: null, route_version: null }, 'default')).toBe('m');
    expect(runTarget({ model: null, route: 'r', route_version: null }, 'default')).toBe('route r');
    expect(runTarget({ model: null, route: 'r', route_version: 12 }, 'default')).toBe(
      'route r v12',
    );
  });

  it('REQ-500: a suite with no schedule says so', async () => {
    renderSignedIn({ hash: '#/ai/evals?suite=triage', routes: ON });
    expect(await screen.findByText('Not scheduled.')).toBeInTheDocument();
    const runs = await screen.findByRole('table', { name: 'Runs, newest first' });
    expect(within(runs).queryByText('by schedule')).not.toBeInTheDocument();
  });

  it('REQ-500: the schedule line reads again while open, and a fire reloads the run list', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let fired = false;
      let listed = 0;
      const schedule = (over: object) =>
        json(200, {
          suite: 'triage',
          cron: '0 * * * *',
          timezone: 'UTC',
          paused: false,
          next_fire_at: '2026-12-14T02:00:00.000Z',
          last_fired_at: null,
          last_run_id: null,
          created_by: null,
          updated_at: AT,
          ...over,
        });
      renderSignedIn({
        hash: '#/ai/evals?suite=triage',
        routes: {
          ...ON,
          'GET /ai/eval-suites/triage/schedule': () =>
            fired
              ? schedule({ paused: true, next_fire_at: null, last_run_id: NEW_ID })
              : schedule({}),
          'GET /ai/eval-runs?suite=triage': () => {
            listed += 1;
            return json(200, {
              runs: fired
                ? [run({ id: NEW_ID, scheduled_for: '2026-12-14T01:00:00.000Z' }), run()]
                : [run()],
            });
          },
        },
      });
      await screen.findByText(/, next/);
      const runs = await screen.findByRole('table', { name: 'Runs, newest first' });
      const before = listed;
      fired = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await screen.findByText(/^Scheduled/)).toHaveTextContent(
        'Scheduled 0 * * * * (UTC), paused.',
      );
      expect(await within(runs).findByRole('link', { name: NEW_ID })).toBeInTheDocument();
      expect(listed).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-500: a schedule poll that fails keeps the line already shown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let down = false;
      renderSignedIn({
        hash: '#/ai/evals?suite=triage',
        routes: {
          ...ON,
          'GET /ai/eval-suites/triage/schedule': () =>
            down
              ? apiError(500, 'internal', 'boom')
              : json(200, {
                  suite: 'triage',
                  cron: '0 * * * *',
                  timezone: 'UTC',
                  paused: true,
                  next_fire_at: null,
                  last_fired_at: null,
                  last_run_id: null,
                  created_by: null,
                  updated_at: AT,
                }),
        },
      });
      await screen.findByText(/^Scheduled/);
      down = true;
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(screen.getByText(/^Scheduled/)).toHaveTextContent(
        'Scheduled 0 * * * * (UTC), paused.',
      );
      expect(screen.queryByText('The schedule couldn’t be read.')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-500: a paused schedule reads as paused', async () => {
    renderSignedIn({
      hash: '#/ai/evals?suite=triage',
      routes: {
        ...ON,
        'GET /ai/eval-suites/triage/schedule': () =>
          json(200, {
            suite: 'triage',
            cron: '0 * * * *',
            timezone: 'UTC',
            paused: true,
            next_fire_at: null,
            last_fired_at: null,
            last_run_id: null,
            created_by: null,
            updated_at: AT,
          }),
      },
    });
    expect(await screen.findByText(/^Scheduled/)).toHaveTextContent(
      'Scheduled 0 * * * * (UTC), paused.',
    );
  });

  it('REQ-283: no suites shows how to save one', async () => {
    renderSignedIn({
      hash: '#/ai/evals',
      routes: { ...ON, 'GET /ai/eval-suites': () => json(200, { suites: [] }) },
    });
    expect(await screen.findByText('No eval suites yet')).toBeInTheDocument();
  });

  it('REQ-283: a suite shows its prompt and runs, and Run starts one and opens it', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/ai/evals?suite=triage',
      routes: {
        ...ON,
        'POST /ai/eval-suites/triage/runs': () =>
          json(202, run({ id: NEW_ID, state: 'queued', started_at: null, finished_at: null })),
        [`GET /ai/eval-runs/${NEW_ID}`]: () =>
          json(200, detail({ id: NEW_ID, state: 'succeeded' })),
      },
    });
    expect(await screen.findByRole('heading', { name: 'triage' })).toBeInTheDocument();
    expect(await screen.findByText('Classify: {{trigger.body.subject}}')).toBeInTheDocument();
    const runs = await screen.findByRole('table', { name: 'Runs, newest first' });
    expect(within(runs).getByRole('link', { name: RUN_ID })).toHaveAttribute(
      'href',
      `#/ai/evals?suite=triage&run=${RUN_ID}`,
    );
    await user.click(screen.getByRole('button', { name: 'Run version 2' }));
    await waitFor(() => {
      expect(window.location.hash).toBe(`#/ai/evals?suite=triage&run=${NEW_ID}`);
    });
    expect(await screen.findByRole('heading', { name: NEW_ID })).toBeInTheDocument();
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe('/ai/eval-suites/triage/runs');
    expect(post?.body).toBe('{}');
  });

  it('REQ-283: a run at its limit shows the api error', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/ai/evals?suite=triage',
      routes: {
        ...ON,
        'POST /ai/eval-suites/triage/runs': () =>
          apiError(409, 'eval_run_limit_reached', 'A workspace runs at most 3 evals at once'),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Run version 2' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('eval_run_limit_reached');
  });

  it('REQ-283: a run shows its pass rate, cost, confusion matrix and cases', async () => {
    renderSignedIn({ hash: `#/ai/evals?suite=triage&run=${RUN_ID}`, routes: ON });
    expect(await screen.findByRole('heading', { name: RUN_ID })).toBeInTheDocument();
    expect(screen.getByText('Pass rate').closest('div')).toHaveTextContent('66.6%');
    expect(screen.getByText('Pass / fail / error').closest('div')).toHaveTextContent('2 / 1 / 0');
    expect(screen.getByText('Cost', { selector: 'dt' }).closest('div')).toHaveTextContent(
      '$0.00125',
    );
    expect(screen.getByText('Latency p50 / p95').closest('div')).toHaveTextContent('120 / 300 ms');
    expect(screen.getByText('Finished: 3 of 3 cases done.', SHOWN)).toBeInTheDocument();
    const matrix = screen.getByRole('table', {
      name: 'Confusion for category: expected by row, answered by column',
    });
    expect(
      within(matrix)
        .getAllByRole('row')
        .map((r) => r.textContent),
    ).toEqual(['Expected"billing""bug"other', '"billing"100', '"bug"110', 'other000']);
    const cases = screen.getByRole('table', { name: 'Cases' });
    expect(
      within(cases)
        .getAllByRole('row')
        .slice(1)
        .map((r) => r.textContent),
    ).toEqual(['refundPassluna110$0.0005120 ms', 'crashFailcategoryluna110unpriced300 ms']);
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
  });

  it('REQ-283: ranks confusion cells by value for the fade', async () => {
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        [`GET /ai/eval-runs/${RUN_ID}`]: () =>
          json(
            200,
            detail({
              summary: {
                ...detail().summary,
                confusion: [
                  {
                    field: 'category',
                    labels: ['"billing"', '"bug"', null],
                    counts: [
                      [7, 0, 1],
                      [2, 5, 0],
                      [0, 0, 3],
                    ],
                  },
                ],
              },
            }),
          ),
      },
    });
    const matrix = await screen.findByRole('table', {
      name: 'Confusion for category: expected by row, answered by column',
    });
    const rows = within(matrix).getAllByRole('row').slice(1);
    const billingRow = rows[0];
    if (billingRow === undefined) throw new Error('Missing billing row');
    const billingCells = within(billingRow).getAllByRole('cell');
    const largestCell = billingCells[0];
    const zeroCell = billingCells[1];
    if (largestCell === undefined || zeroCell === undefined)
      throw new Error('Missing billing cells');
    expect(largestCell).toHaveClass('cell-fade');
    expect(largestCell).toHaveAttribute('data-fade-rank', '0');
    expect(zeroCell).not.toHaveClass('cell-fade');
    // The heat map (D-2491): right answers on the diagonal, each cell tinted by its row share.
    expect(largestCell).toHaveAttribute('data-diag');
    expect(largestCell).toHaveAttribute('data-heat');
    expect(zeroCell).not.toHaveAttribute('data-heat');
  });

  it('REQ-283: a confusion cell takes one of four tints by its share of the row', () => {
    expect(heatLevel(0, 10)).toBe(0);
    expect(heatLevel(1, 0)).toBe(0);
    expect(heatLevel(1, 100)).toBe(1);
    expect(heatLevel(10, 100)).toBe(2);
    expect(heatLevel(40, 100)).toBe(3);
    expect(heatLevel(70, 100)).toBe(4);
  });

  it('REQ-283: an unfinished run is read again until it ends, and can be cancelled', async () => {
    const user = userEvent.setup();
    let reads = 0;
    let cancelled = false;
    const { calls } = renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        [`GET /ai/eval-runs/${RUN_ID}`]: () => {
          reads += 1;
          return json(
            200,
            cancelled
              ? detail({ state: 'cancelled' })
              : detail({ state: 'running', finished_at: null }),
          );
        },
        [`POST /ai/eval-runs/${RUN_ID}/cancel`]: () => {
          cancelled = true;
          return json(200, run({ state: 'cancelled' }));
        },
      },
    });
    expect(await screen.findByText('Running: 3 of 3 cases done.', SHOWN)).toBeInTheDocument();
    await waitFor(
      () => {
        expect(reads).toBeGreaterThanOrEqual(2);
      },
      { timeout: 5_000 },
    );
    await user.click(screen.getByRole('button', { name: 'Cancel run' }));
    await waitFor(() => {
      expect(screen.getByText('Cancelled: 3 of 3 cases done.', SHOWN)).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    expect(evalCalls(calls)).toContain(`POST /ai/eval-runs/${RUN_ID}/cancel`);
    // Finished: no more reads.
    const settled = reads;
    await new Promise((r) => setTimeout(r, 2_600));
    expect(reads).toBe(settled);
  }, 15_000);

  it('REQ-283: the run list reads again after a start and while a run in it is unfinished', async () => {
    const user = userEvent.setup();
    let listed = 0;
    let started = false;
    renderSignedIn({
      hash: '#/ai/evals?suite=triage',
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () => {
          listed += 1;
          return json(200, {
            runs: started
              ? [run({ id: NEW_ID, state: 'running', finished_at: null }), run()]
              : [run()],
          });
        },
        'POST /ai/eval-suites/triage/runs': () => {
          started = true;
          return json(
            202,
            run({ id: NEW_ID, state: 'queued', started_at: null, finished_at: null }),
          );
        },
        [`GET /ai/eval-runs/${NEW_ID}`]: () =>
          json(200, detail({ id: NEW_ID, state: 'running', finished_at: null })),
      },
    });
    const runs = await screen.findByRole('table', { name: 'Runs, newest first' });
    expect(listed).toBe(1);
    await user.click(screen.getByRole('button', { name: 'Run version 2' }));
    expect(await within(runs).findByRole('link', { name: NEW_ID })).toBeInTheDocument();
    const afterStart = listed;
    expect(afterStart).toBeGreaterThanOrEqual(2);
    await waitFor(
      () => {
        expect(listed).toBeGreaterThan(afterStart);
      },
      { timeout: 5_000 },
    );
  }, 15_000);

  it('REQ-283: a run opened under another suite links to its own suite instead', async () => {
    renderSignedIn({
      hash: `#/ai/evals?suite=other&run=${RUN_ID}`,
      routes: {
        ...ON,
        'GET /ai/eval-suites/other': () => json(200, { ...suite, name: 'other' }),
        'GET /ai/eval-runs?suite=other': () => json(200, { runs: [] }),
      },
    });
    const note = await screen.findByText(/belongs to suite/);
    expect(within(note).getByRole('link', { name: 'triage' })).toHaveAttribute(
      'href',
      `#/ai/evals?suite=triage&run=${RUN_ID}`,
    );
    expect(screen.queryByRole('table', { name: 'Cases' })).not.toBeInTheDocument();
  });

  it('REQ-283: an unknown run id shows the 404 and offers no Try again', async () => {
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${NEW_ID}`,
      routes: {
        ...ON,
        [`GET /ai/eval-runs/${NEW_ID}`]: () =>
          apiError(404, 'eval_run_not_found', 'No eval run has that id'),
      },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('eval_run_not_found');
    expect(within(alert).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it.each([
    ['the suites', 'GET /ai/eval-suites', 403, false],
    ['the suite', 'GET /ai/eval-suites/triage', 404, false],
    ['its runs', 'GET /ai/eval-runs?suite=triage', 403, false],
    ['the suite', 'GET /ai/eval-suites/triage', 429, true],
    ['its runs', 'GET /ai/eval-runs?suite=triage', 503, true],
  ])(
    'REQ-283: reading %s (%s) answered %i offers Try again: %s',
    async (_name, route, status, retry) => {
      renderSignedIn({
        hash: '#/ai/evals?suite=triage',
        routes: { ...ON, [route]: () => apiError(status, 'some_code', 'Refused') },
      });
      const alert = await screen.findByRole('alert', undefined, { timeout: 5_000 });
      expect(alert).toHaveTextContent(`some_code (HTTP ${String(status)})`);
      expect(within(alert).queryAllByRole('button', { name: 'Try again' })).toHaveLength(
        retry ? 1 : 0,
      );
    },
    15_000,
  );

  it('REQ-283: an Error outcome shows its code, and a failed run its error line', async () => {
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        [`GET /ai/eval-runs/${RUN_ID}`]: () =>
          json(
            200,
            detail({
              state: 'failed',
              error: { code: 'eval_model_not_allowed', message: 'That model is not allowed' },
              results: [
                {
                  case_id: 'slow',
                  outcome: 'error',
                  output: null,
                  mismatched: [],
                  error_code: 'upstream_timeout',
                  model: 'luna',
                  prompt_tokens: 0,
                  completion_tokens: 0,
                  cost_micros: null,
                  latency_ms: null,
                },
              ],
            }),
          ),
      },
    });
    const cases = await screen.findByRole('table', { name: 'Cases' });
    const row = within(cases).getAllByRole('row')[1];
    expect(row).toHaveTextContent('slowErrorupstream_timeoutluna0unpriced');
    expect(row?.querySelector('[data-status="failed"]')).toHaveTextContent('Error');
    expect(
      screen.getByText(
        'Failed: 3 of 3 cases done. That model is not allowed (eval_model_not_allowed).',
        SHOWN,
      ),
    ).toBeInTheDocument();
  });

  it('REQ-283: a run with unpriced cases says the cost leaves them out', async () => {
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        [`GET /ai/eval-runs/${RUN_ID}`]: () =>
          json(200, detail({ summary: { ...detail().summary, unpriced: 2 } })),
      },
    });
    expect(
      await screen.findByText('2 cases had no price for their model, so the cost leaves them out.'),
    ).toBeInTheDocument();
  });

  it('REQ-283: eval calls ride the session cookie and send no authorization header', async () => {
    const { calls } = renderSignedIn({ hash: `#/ai/evals?suite=triage&run=${RUN_ID}`, routes: ON });
    await screen.findByRole('table', { name: 'Cases' });
    const evals = calls.filter((c) => c.path.includes('/ai/eval'));
    expect(evals.length).toBeGreaterThanOrEqual(4);
    for (const call of evals) expect(call.headers.get('authorization')).toBeNull();
  });

  it('REQ-283: Load older runs appends page two, and the button goes away on the last page', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/ai/evals?suite=triage',
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () => json(200, { runs: [run()], next_cursor: 'c2' }),
        'GET /ai/eval-runs?suite=triage&cursor=c2': () =>
          json(200, { runs: [run({ id: NEW_ID })], next_cursor: null }),
      },
    });
    expect(await screen.findByText('Showing the newest 1 run.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load older runs' }));
    expect(await screen.findByRole('link', { name: NEW_ID })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: RUN_ID })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load older runs' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Showing the newest/)).not.toBeInTheDocument();
    expect(evalCalls(calls)).toContain('GET /ai/eval-runs?suite=triage&cursor=c2');
  });

  it('REQ-283: the load that ends paging moves focus to the first appended run, not the page body', async () => {
    const user = userEvent.setup();
    const older = 'evr_88888888-2222-3333-4444-555555555555';
    renderSignedIn({
      hash: '#/ai/evals?suite=triage',
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () =>
          json(200, { runs: [run(), run({ id: NEW_ID })], next_cursor: 'c2' }),
        'GET /ai/eval-runs?suite=triage&cursor=c2': () =>
          json(200, { runs: [run({ id: older })], next_cursor: null }),
      },
    });
    expect(await screen.findByText('Showing the newest 2 runs.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load older runs' }));
    const appended = await screen.findByRole('link', { name: older });
    await waitFor(() => {
      expect(document.activeElement).toBe(appended);
    });
    expect(document.activeElement).not.toBe(document.body);
  });

  it('REQ-283: a failed older page shows its error with Try again, and the loaded runs stay', async () => {
    const user = userEvent.setup();
    let failing = true;
    renderSignedIn({
      hash: '#/ai/evals?suite=triage',
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () => json(200, { runs: [run()], next_cursor: 'c2' }),
        'GET /ai/eval-runs?suite=triage&cursor=c2': () =>
          failing
            ? apiError(500, 'internal', 'The api hit an error')
            : json(200, { runs: [run({ id: NEW_ID })], next_cursor: null }),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Load older runs' }));
    const alert = await screen.findByRole('alert', undefined, { timeout: 5_000 });
    expect(alert).toHaveTextContent('internal (HTTP 500)');
    expect(screen.getByRole('link', { name: RUN_ID })).toBeInTheDocument();
    failing = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: NEW_ID })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  }, 15_000);

  it('REQ-283: a last page has no Showing the newest note', async () => {
    renderSignedIn({ hash: '#/ai/evals?suite=triage', routes: ON });
    await screen.findByRole('table', { name: 'Runs, newest first' });
    expect(screen.queryByText(/Showing the newest/)).not.toBeInTheDocument();
  });

  it('REQ-283: the suite, run and case tables turn into labelled cards on a narrow screen', async () => {
    renderSignedIn({ hash: `#/ai/evals?suite=triage&run=${RUN_ID}`, routes: ON });
    const cases = await screen.findByRole('table', { name: 'Cases' });
    const tables = [
      screen.getByRole('table', { name: 'Eval suites' }),
      await screen.findByRole('table', { name: 'Runs, newest first' }),
      cases,
    ];
    for (const table of tables) {
      expect(table).toHaveClass('max-md:block');
      const headers = within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent);
      for (const row of within(table).getAllByRole('row').slice(1)) {
        expect(row).toHaveClass('max-md:block');
        expect(
          within(row)
            .getAllByRole('cell')
            .map((c) => c.getAttribute('data-label')),
        ).toEqual(headers);
      }
    }
    // A matrix reads only as a grid, so it keeps its table on any width.
    expect(
      screen.getByRole('table', {
        name: 'Confusion for category: expected by row, answered by column',
      }),
    ).not.toHaveClass('max-md:block');
  });

  it('REQ-283: the run state is said through the page’s lasting live region, from the first', async () => {
    let state: EvalRun['state'] = 'running';
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        [`GET /ai/eval-runs/${RUN_ID}`]: () =>
          json(200, detail({ state, finished_at: state === 'running' ? null : AT })),
      },
    });
    await waitFor(() => {
      expect(live()).toHaveTextContent('Running: 3 of 3 cases done.');
    });
    // The line in the panel is no live region of its own, or the reader would hear it twice.
    expect(screen.getByText('Running: 3 of 3 cases done.', SHOWN)).not.toHaveAttribute('role');
    state = 'succeeded';
    await waitFor(
      () => {
        expect(live()).toHaveTextContent('Finished: 3 of 3 cases done.');
      },
      { timeout: 8_000 },
    );
  }, 15_000);

  it('REQ-283: a run reopened from the cache says its fresh state at once, never the cached one (#1345)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const go = (hash: string): void => {
      window.location.hash = hash;
      window.dispatchEvent(new HashChangeEvent('hashchange', { newURL: window.location.href }));
    };
    const said: string[] = [];
    const watch = new MutationObserver(() => {
      said.push(live().textContent);
    });
    try {
      let state: EvalRun['state'] = 'running';
      renderSignedIn({
        hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
        routes: {
          ...ON,
          [`GET /ai/eval-runs/${RUN_ID}`]: () =>
            json(200, detail({ state, finished_at: state === 'running' ? null : AT })),
        },
      });
      await waitFor(() => {
        expect(live()).toHaveTextContent('Running: 3 of 3 cases done.');
      });
      go('#/ai/evals?suite=triage');
      await waitFor(() => {
        expect(screen.queryByRole('table', { name: 'Cases' })).toBeNull();
      });
      // Past the announcer's gap, so nothing said before holds the next line back.
      await vi.advanceTimersByTimeAsync(6_000);
      state = 'succeeded';
      watch.observe(live(), { childList: true, characterData: true, subtree: true });
      go(`#/ai/evals?suite=triage&run=${RUN_ID}`);
      await waitFor(
        () => {
          expect(live()).toHaveTextContent('Finished: 3 of 3 cases done.');
        },
        { timeout: 2_000 },
      );
      expect(said.filter((m) => m.startsWith('Running'))).toEqual([]);
    } finally {
      watch.disconnect();
      vi.useRealTimers();
    }
  }, 15_000);

  it('REQ-283: the page passes axe with a run open', async () => {
    renderSignedIn({ hash: `#/ai/evals?suite=triage&run=${RUN_ID}`, routes: ON });
    await screen.findByRole('table', { name: 'Cases' });
    await screen.findByText('Not scheduled.');
    expect(await axeViolations(document.body)).toEqual([]);
  });
});

describe('REQ-501: comparing runs', () => {
  it('REQ-501: picking an earlier run shows the pass-rate change and each changed case', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () =>
          json(200, {
            runs: [
              run(),
              run({
                id: NEW_ID,
                model: 'luna-old',
                suite_version: 1,
                created_at: '2026-12-07T07:00:00.000000Z',
              }),
            ],
          }),
        [`GET /ai/eval-runs/${RUN_ID}/compare?against=${NEW_ID}`]: () =>
          json(200, {
            base: run({ id: NEW_ID, suite_version: 1 }),
            head: run(),
            pass_rate: { base: 0.5, head: 2 / 3, delta: 2 / 3 - 0.5 },
            counts: { compared: 3, fixed: 1, broke: 0, answer_changed: 1, unchanged: 1 },
            changes: [
              {
                case_id: 'crash',
                change: 'fixed',
                base: { outcome: 'error', output: null, mismatched: [], error_code: 'ai_timeout' },
                head: {
                  outcome: 'pass',
                  output: { category: 'bug' },
                  mismatched: [],
                  error_code: null,
                },
              },
              {
                case_id: 'late',
                change: 'answer_changed',
                base: {
                  outcome: 'fail',
                  output: { category: 'bug' },
                  mismatched: ['category'],
                  error_code: null,
                },
                head: {
                  outcome: 'fail',
                  output: { category: 'other' },
                  mismatched: ['category'],
                  error_code: null,
                },
              },
            ],
            only_in_base: [],
            only_in_head: ['new'],
          }),
      },
    });
    const picker = await screen.findByLabelText('Compare with an earlier run');
    expect(evalCalls(calls).some((c) => c.includes('/compare'))).toBe(false);
    await user.selectOptions(picker, NEW_ID);
    const table = await screen.findByRole('table', { name: 'Changed cases' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('crashFixedError (ai_timeout)Pass: {"category":"bug"}');
    expect(rows[1]).toHaveTextContent('lateAnswer changed');
    expect(screen.getByText('+16.6 pts')).toBeInTheDocument();
    expect(screen.getByText('Over the 3 cases both runs scored.')).toBeInTheDocument();
    expect(screen.getByText('Left out, scored by one run only: new.')).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-501: only earlier runs are offered, and the compare reads again until both runs finish', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
      let reads = 0;
      const later = 'evr_77777777-2222-3333-4444-555555555555';
      const empty = {
        pass_rate: { base: null, head: null, delta: null },
        counts: { compared: 0, fixed: 0, broke: 0, answer_changed: 0, unchanged: 0 },
        changes: [],
        only_in_base: [],
        only_in_head: [],
      };
      renderSignedIn({
        hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
        routes: {
          ...ON,
          'GET /ai/eval-runs?suite=triage': () =>
            json(200, {
              runs: [
                run({ id: later, created_at: '2026-12-09T07:00:00.000000Z' }),
                run(),
                run({ id: NEW_ID, created_at: '2026-12-07T07:00:00.000000Z' }),
              ],
            }),
          [`GET /ai/eval-runs/${RUN_ID}/compare?against=${NEW_ID}`]: () => {
            reads += 1;
            // The head is still running for the first two reads.
            const head = reads <= 2 ? run({ state: 'running', finished_at: null }) : run();
            return json(200, { base: run({ id: NEW_ID }), head, ...empty });
          },
        },
      });
      const picker = await screen.findByLabelText('Compare with an earlier run');
      const values = within(picker)
        .getAllByRole('option')
        .map((o) => o.getAttribute('value'));
      expect(values).toEqual(['', NEW_ID]);
      await user.selectOptions(picker, NEW_ID);
      await screen.findByText('Over the 0 cases both runs scored, while a run is still going.');
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await screen.findByText('Over the 0 cases both runs scored.');
      const settled = reads;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(reads).toBe(settled);
      expect(settled).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-501: a failed read of a compare still going keeps reading, slower, until both runs finish', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
      let reads = 0;
      const empty = {
        pass_rate: { base: null, head: null, delta: null },
        counts: { compared: 0, fixed: 0, broke: 0, answer_changed: 0, unchanged: 0 },
        changes: [],
        only_in_base: [],
        only_in_head: [],
      };
      renderSignedIn({
        hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
        routes: {
          ...ON,
          'GET /ai/eval-runs?suite=triage': () =>
            json(200, {
              runs: [run(), run({ id: NEW_ID, created_at: '2026-12-07T07:00:00.000000Z' })],
            }),
          [`GET /ai/eval-runs/${RUN_ID}/compare?against=${NEW_ID}`]: () => {
            reads += 1;
            // Running, then one failed read, then finished.
            if (reads === 2) return apiError(500, 'internal', 'The api hit an error');
            const head = reads === 1 ? run({ state: 'running', finished_at: null }) : run();
            return json(200, { base: run({ id: NEW_ID }), head, ...empty });
          },
        },
      });
      await user.selectOptions(await screen.findByLabelText('Compare with an earlier run'), NEW_ID);
      await screen.findByText('Over the 0 cases both runs scored, while a run is still going.');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(reads).toBe(2);
      const section = screen.getByRole('region', { name: 'Compare runs' });
      await within(section).findByText('The api hit an error');
      // After a failure it waits four times as long before asking again.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(reads).toBe(2);
      await vi.advanceTimersByTimeAsync(6_000);
      await screen.findByText('Over the 0 cases both runs scored.');
      expect(within(section).queryByRole('alert')).not.toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(reads).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-501: a compare that answers 404 while a run is going stops reading', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
      let reads = 0;
      renderSignedIn({
        hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
        routes: {
          ...ON,
          'GET /ai/eval-runs?suite=triage': () =>
            json(200, {
              runs: [run(), run({ id: NEW_ID, created_at: '2026-12-07T07:00:00.000000Z' })],
            }),
          [`GET /ai/eval-runs/${RUN_ID}/compare?against=${NEW_ID}`]: () => {
            reads += 1;
            if (reads > 1) return apiError(404, 'not_found', 'eval run not found');
            return json(200, {
              base: run({ id: NEW_ID }),
              head: run({ state: 'running', finished_at: null }),
              pass_rate: { base: null, head: null, delta: null },
              counts: { compared: 0, fixed: 0, broke: 0, answer_changed: 0, unchanged: 0 },
              changes: [],
              only_in_base: [],
              only_in_head: [],
            });
          },
        },
      });
      await user.selectOptions(await screen.findByLabelText('Compare with an earlier run'), NEW_ID);
      await screen.findByText('Over the 0 cases both runs scored, while a run is still going.');
      await vi.advanceTimersByTimeAsync(2_000);
      await screen.findByText('eval run not found');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("REQ-501: when the suite's runs can't be read, the compare says so and can read them again", async () => {
    const user = userEvent.setup();
    let failing = true;
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () =>
          failing
            ? apiError(500, 'internal', 'The api hit an error')
            : json(200, {
                runs: [run(), run({ id: NEW_ID, created_at: '2026-12-07T07:00:00.000000Z' })],
              }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Compare runs' });
    expect(section).toHaveTextContent(
      'The suite’s runs couldn’t be read, so there are no earlier runs to compare with.',
    );
    expect(within(section).queryByLabelText('Compare with an earlier run')).not.toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
    failing = false;
    await user.click(within(section).getByRole('button', { name: 'Try again' }));
    await within(section).findByLabelText('Compare with an earlier run');
  });

  it('REQ-501: the picker reaches a run that is only on page two', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () => json(200, { runs: [run()], next_cursor: 'c2' }),
        'GET /ai/eval-runs?suite=triage&cursor=c2': () =>
          json(200, {
            runs: [run({ id: NEW_ID, created_at: '2026-12-07T07:00:00.000000Z' })],
            next_cursor: null,
          }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Compare runs' });
    await user.click(within(section).getByRole('button', { name: 'Load older runs' }));
    const picker = await within(section).findByLabelText('Compare with an earlier run');
    expect(within(picker).getByRole('option', { name: new RegExp(NEW_ID) })).toBeInTheDocument();
    expect(within(section).queryByRole('button', { name: 'Load older runs' })).toBeNull();
  });

  it('REQ-501: a failed run list read is one alert, in the suite panel; the picker says it in plain text', async () => {
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () => apiError(500, 'internal', 'The api hit an error'),
      },
    });
    const section = await screen.findByRole('region', { name: 'Compare runs' });
    expect(section).toHaveTextContent('The suite’s runs couldn’t be read');
    const alerts = await screen.findAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent('internal (HTTP 500)');
    expect(within(section).queryByRole('alert')).toBeNull();
  });

  it('REQ-501: a failed older page is one alert, from the suite panel; the picker says it in plain text', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () => json(200, { runs: [run()], next_cursor: 'c2' }),
        'GET /ai/eval-runs?suite=triage&cursor=c2': () =>
          apiError(500, 'internal', 'The api hit an error'),
      },
    });
    const section = await screen.findByRole('region', { name: 'Compare runs' });
    await user.click(within(section).getByRole('button', { name: 'Load older runs' }));
    const alert = await screen.findByRole('alert', undefined, { timeout: 5_000 });
    expect(alert).toHaveTextContent('internal (HTTP 500)');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(within(section).queryByRole('alert')).toBeNull();
    expect(section).toHaveTextContent('Older runs couldn’t be read.');
  }, 15_000);

  it('REQ-501: the load that ends paging in the picker moves focus to the picker, not the page body', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () => json(200, { runs: [run()], next_cursor: 'c2' }),
        'GET /ai/eval-runs?suite=triage&cursor=c2': () =>
          json(200, {
            runs: [run({ id: NEW_ID, created_at: '2026-12-07T07:00:00.000000Z' })],
            next_cursor: null,
          }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Compare runs' });
    await user.click(within(section).getByRole('button', { name: 'Load older runs' }));
    const picker = await within(section).findByLabelText('Compare with an earlier run');
    await within(picker).findByRole('option', { name: new RegExp(NEW_ID) });
    await waitFor(() => {
      expect(document.activeElement).toBe(picker);
    });
    expect(document.activeElement).not.toBe(document.body);
  });

  it('REQ-501: an older page with nothing earlier leaves a focused note, not the page body', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () => json(200, { runs: [run()], next_cursor: 'c2' }),
        'GET /ai/eval-runs?suite=triage&cursor=c2': () =>
          json(200, { runs: [], next_cursor: null }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Compare runs' });
    await user.click(within(section).getByRole('button', { name: 'Load older runs' }));
    await screen.findByText('No earlier runs of this suite.');
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Compare runs' }));
    });
  });

  it('REQ-501: a 0% tile against a <0.1% one reads as a signed change under a tenth, coloured by its sign', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/ai/evals?suite=triage&run=${RUN_ID}`,
      routes: {
        ...ON,
        'GET /ai/eval-runs?suite=triage': () =>
          json(200, {
            runs: [run(), run({ id: NEW_ID, created_at: '2026-12-07T07:00:00.000000Z' })],
          }),
        [`GET /ai/eval-runs/${RUN_ID}/compare?against=${NEW_ID}`]: () =>
          json(200, {
            base: run({ id: NEW_ID }),
            head: run(),
            pass_rate: { base: 0.0004, head: 0, delta: -0.0004 },
            counts: { compared: 3, fixed: 0, broke: 0, answer_changed: 0, unchanged: 3 },
            changes: [],
            only_in_base: [],
            only_in_head: [],
          }),
      },
    });
    await user.selectOptions(await screen.findByLabelText('Compare with an earlier run'), NEW_ID);
    expect(await screen.findByText('−<0.1 pts')).toHaveClass('text-danger-text');
  });

  it('REQ-501: a suite with one run offers nothing to compare', async () => {
    renderSignedIn({ hash: `#/ai/evals?suite=triage&run=${RUN_ID}`, routes: ON });
    await screen.findByRole('table', { name: 'Cases' });
    expect(screen.queryByLabelText('Compare with an earlier run')).not.toBeInTheDocument();
  });

  it('REQ-501: the change reads in signed points, rounded toward zero', () => {
    expect(delta(null, 0.5)).toBe('–');
    expect(delta(0.5, null)).toBe('–');
    expect(delta(0.5, 0.5)).toBe('±0 pts');
    expect(delta(0, 0.25)).toBe('+25 pts');
    expect(delta(0.5, 2 / 3)).toBe('+16.6 pts');
    expect(delta(2 / 5, 3 / 5)).toBe('+20 pts');
    expect(delta(7 / 10, 2 / 10)).toBe('−50 pts');
    // The difference of the two tiles as displayed: they read 16.6% and 83.3%, so 66.7.
    expect(percent(1 / 6)).toBe('16.6%');
    expect(percent(5 / 6)).toBe('83.3%');
    expect(delta(1 / 6, 5 / 6)).toBe('+66.7 pts');
    // Two rates that display alike show no change, however small the true one.
    expect(delta(0.5001, 0.5009)).toBe('±0 pts');
  });

  it('REQ-501: a 0% rate against a <0.1% one is a change under a tenth, with its sign', () => {
    expect(percent(0.0004)).toBe('<0.1%');
    expect(delta(0, 0.0004)).toBe('+<0.1 pts');
    expect(delta(0.0004, 0)).toBe('−<0.1 pts');
    // Both under a tenth read alike, so there is no change to show.
    expect(delta(0.0002, 0.0009)).toBe('±0 pts');
  });
});

describe('percent', () => {
  it('REQ-283: whole numbers at the ends, one place between, a dash before any case', () => {
    expect(percent(null)).toBe('–');
    expect(percent(1)).toBe('100%');
    expect(percent(0)).toBe('0%');
    expect(percent(0.5)).toBe('50.0%');
    // Rounded down, so one failure in thousands never reads as a full pass.
    expect(percent(0.9996)).toBe('99.9%');
    expect(percent(0.0004)).toBe('<0.1%');
  });

  it('REQ-283: percent shows displayedTenths, the exact floor of p/n in tenths, for every n up to 1000', () => {
    const shown = (t: number, rate: number): string =>
      rate === 0 ? '0%' : t === 1000 ? '100%' : t === 0 ? '<0.1%' : `${(t / 10).toFixed(1)}%`;
    const wrong: string[] = [];
    for (let n = 1; n <= 1000; n++) {
      for (let p = 0; p <= n; p++) {
        const t = displayedTenths(p / n);
        // Exact integers divided once, so this floor carries no float noise.
        if (t !== Math.floor((1000 * p) / n) || percent(p / n) !== shown(t, p / n))
          wrong.push(`${String(p)}/${String(n)}`);
      }
    }
    expect(wrong).toEqual([]);
    // A rate summed to 0.7999999999999999 is 80%, not 79.9%.
    expect(displayedTenths(0.7 + 0.1)).toBe(800);
    expect(percent(0.7 + 0.1)).toBe('80.0%');
    // A share a hair under a full pass still never reads 100%.
    expect(percent(1 - 1e-9)).toBe('99.9%');
  });
});
