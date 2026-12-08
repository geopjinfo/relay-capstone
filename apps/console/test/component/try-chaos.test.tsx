// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DemoRunList, DemoWorkflowList, Run } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient } from '../../src/api/api-fetch.js';
import { MAX_BACKOFF_MS } from '../../src/hooks/polling.js';
import { CHAOS_POLL_MS, chaosPoll } from '../../src/routes/try/use-trial.js';
import { createVisitorStore } from '../../src/api/demo-visitor-store.js';
import { createTokenStore } from '../../src/api/token-store.js';
import { App } from '../../src/app/app.js';
import { createQueryClient } from '../../src/app/query-client.js';
import { axeViolations } from '../support/axe.js';
import { apiError, fakeFetch, json, type Responder } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';

// REQ-490 part two: on a server running the chaos demo, the Try page adds a Kill worker button
// to a running run and the crash-test counters; anywhere else it leaves both out.
const TOKEN = `rdv_${'A'.repeat(43)}`;
const SLOW = 'wf_slow_fulfillment';
const RUN_ID = 'run_c1';

const WORKFLOWS: DemoWorkflowList = {
  workflows: [{ workflow_id: SLOW, name: 'Slow order fulfillment', description: null }],
};
const STATS = { kills: 2, executed: 3, replayed: 2, duplicates: 0 };

function runAs(status: Run['status']): Run {
  return runOf(SLOW, {
    run_id: RUN_ID,
    status,
    steps: [stepOf({ step_seq: 1, node_id: 'confirm', type: 'notify', status: 'dispatching' })],
  });
}

function renderTry(routes: Record<string, Responder>) {
  window.sessionStorage.clear();
  window.sessionStorage.setItem('relay.demo.visitor', TOKEN);
  window.sessionStorage.setItem('relay.demo.visitor_expires', '2099-01-01T00:00:00.000Z');
  window.location.hash = '#/try';
  const tokens = createTokenStore(window.sessionStorage);
  const visitors = createVisitorStore(window.sessionStorage);
  const fake = fakeFetch({
    'GET /demo/workflows': () => json(200, WORKFLOWS),
    'POST /demo/runs': () => json(202, { run_id: RUN_ID, status: 'queued' }),
    'GET /demo/runs': () =>
      json(200, {
        runs: [
          {
            run_id: RUN_ID,
            workflow_id: SLOW,
            status: 'running',
            created_at: '2026-12-08T00:00:00.000Z',
            finished_at: null,
          },
        ],
      } satisfies DemoRunList),
    ...routes,
  });
  const client = createApiClient({ fetch: fake.fetch, tokens });
  const demo = { client: createApiClient({ fetch: fake.fetch, tokens: visitors }), visitors };
  const view = render(
    <App services={{ client, tokens, demo }} queryClient={createQueryClient()} />,
  );
  return { ...view, calls: fake.calls };
}

async function openRun(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(await screen.findByRole('button', { name: new RegExp(RUN_ID) }));
}

beforeEach(() => {
  window.sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('#/try chaos demo (REQ-490)', () => {
  it('REQ-490: shows the counters and kills the worker of a running run with the visitor token', async () => {
    const user = userEvent.setup();
    const { calls, container } = renderTry({
      'GET /chaos/demo/stats': () => json(200, STATS),
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('running')),
      [`POST /chaos/demo/runs/${RUN_ID}/kill-worker`]: () => json(202, { run_id: RUN_ID }),
    });
    const counters = await screen.findByRole('region', { name: 'Crash test' });
    expect(counters).toHaveTextContent('Side effects carried out twice0');
    expect(counters).toHaveTextContent('Repeats answered from the record2');
    await openRun(user);
    await user.click(await screen.findByRole('button', { name: 'Kill worker' }));
    expect(
      await screen.findByText(/Worker killed\. Another worker takes this run over/),
    ).toBeInTheDocument();
    const kill = calls.find((c) => c.path === `/chaos/demo/runs/${RUN_ID}/kill-worker`);
    expect(kill?.method).toBe('POST');
    expect(kill?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-486: on a deployment with no kill switch, shows the counters without the crash test or Kill worker', async () => {
    const user = userEvent.setup();
    const { container } = renderTry({
      'GET /chaos/demo/stats': () => json(200, { ...STATS, kills: 0, kill_available: false }),
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('running')),
    });
    const counters = await screen.findByRole('region', { name: 'What the mock services did' });
    expect(counters).toHaveTextContent('Side effects carried out twice0');
    expect(counters).not.toHaveTextContent('Workers killed');
    expect(screen.queryByRole('region', { name: 'Crash test' })).not.toBeInTheDocument();
    await openRun(user);
    expect(
      await screen.findByRole('heading', { level: 2, name: /Slow order fulfillment/ }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Kill worker' })).not.toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-490: leaves the panel out when the server has no chaos demo', async () => {
    const user = userEvent.setup();
    const { calls } = renderTry({
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('running')),
    });
    await openRun(user);
    expect(
      await screen.findByRole('heading', { level: 2, name: /Slow order fulfillment/ }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Kill worker' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Crash test' })).not.toBeInTheDocument();
    expect(calls.some((c) => c.path === '/chaos/demo/stats')).toBe(true);
  });

  it('REQ-490: the counters refresh every 5 s, back off while failing, and stop on a 404', () => {
    const httpError = (status: number) =>
      new ApiError({ kind: 'http', status, message: 'x', requestId: 'r' });
    expect(chaosPoll({ status: 'success', error: null })).toBe(CHAOS_POLL_MS);
    expect(CHAOS_POLL_MS).toBe(5_000);
    expect(chaosPoll({ status: 'error', error: httpError(503) })).toBe(
      Math.min(CHAOS_POLL_MS * 4, MAX_BACKOFF_MS),
    );
    expect(chaosPoll({ status: 'error', error: httpError(404) })).toBe(false);
  });

  it('REQ-490: shows new counts after the next poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let executed = 3;
    renderTry({ 'GET /chaos/demo/stats': () => json(200, { ...STATS, executed }) });
    const counters = await screen.findByRole('region', { name: 'Crash test' });
    expect(counters).toHaveTextContent('Side effects carried out3');
    executed = 4;
    await vi.advanceTimersByTimeAsync(CHAOS_POLL_MS + 100);
    await waitFor(() => {
      expect(counters).toHaveTextContent('Side effects carried out4');
    });
  });

  it('REQ-490: a lapsed token on the chaos routes ends the visit like the trial api', async () => {
    const user = userEvent.setup();
    renderTry({
      'GET /chaos/demo/stats': () => json(200, STATS),
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('running')),
      [`POST /chaos/demo/runs/${RUN_ID}/kill-worker`]: () =>
        apiError(401, 'unauthorized', 'This trial visit has ended; start a new one'),
    });
    await openRun(user);
    await user.click(await screen.findByRole('button', { name: 'Kill worker' }));
    expect(await screen.findByRole('button', { name: 'Start the trial' })).toBeInTheDocument();
    expect(window.sessionStorage.getItem('relay.demo.visitor')).toBeNull();
  });

  it('REQ-490: any other failure shows the usual error banner, not a refusal sentence', async () => {
    const user = userEvent.setup();
    renderTry({
      'GET /chaos/demo/stats': () => json(200, STATS),
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('running')),
      [`POST /chaos/demo/runs/${RUN_ID}/kill-worker`]: () =>
        apiError(502, 'gate_failed', 'The kill switch failed'),
    });
    await openRun(user);
    await user.click(await screen.findByRole('button', { name: 'Kill worker' }));
    expect(await screen.findByText(/The kill switch failed/)).toBeInTheDocument();
    expect(screen.queryByText(/No worker is holding/)).not.toBeInTheDocument();
  });

  it('REQ-490: a kill message stays with its run, and focus stays on the button', async () => {
    const user = userEvent.setup();
    const other = 'run_c2';
    renderTry({
      'GET /chaos/demo/stats': () => json(200, STATS),
      'GET /demo/runs': () =>
        json(200, {
          runs: [RUN_ID, other].map((run_id) => ({
            run_id,
            workflow_id: SLOW,
            status: 'running' as const,
            created_at: '2026-12-08T00:00:00.000Z',
            finished_at: null,
          })),
        } satisfies DemoRunList),
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('running')),
      [`GET /demo/runs/${other}`]: () => json(200, { ...runAs('running'), run_id: other }),
      [`POST /chaos/demo/runs/${RUN_ID}/kill-worker`]: () => json(202, { run_id: RUN_ID }),
    });
    // Both runs are loaded first, so going back to one is served from cache and its panel
    // renders at once: only the key keeps the other run's kill message from showing there.
    await user.click(await screen.findByRole('button', { name: new RegExp(other) }));
    await screen.findByRole('button', { name: 'Kill worker' });
    await openRun(user);
    const button = await screen.findByRole('button', { name: 'Kill worker' });
    await user.click(button);
    expect(await screen.findByText(/Worker killed\./)).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Kill worker' }));
    await user.click(screen.getByRole('button', { name: new RegExp(other) }));
    expect(screen.getByRole('button', { name: 'Kill worker' })).toBeEnabled();
    expect(screen.queryByText(/Worker killed\./)).not.toBeInTheDocument();
  });

  it('REQ-490: the button is off unless the run is running', async () => {
    const user = userEvent.setup();
    renderTry({
      'GET /chaos/demo/stats': () => json(200, STATS),
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('succeeded')),
    });
    await openRun(user);
    const button = await screen.findByRole('button', { name: 'Kill worker' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(
      'You can kill a worker only while the run is running.',
    );
  });

  it('REQ-490: explains each refusal in plain words', async () => {
    const answers: Record<string, () => Response> = {
      'No worker is holding this run right now': () =>
        apiError(409, 'not_leased', 'No worker holds this run right now'),
      'Try again in 7 seconds.': () =>
        apiError(429, 'too_soon', 'A worker was killed less than 30 s ago', {
          'retry-after': '7',
        }),
      'Try again within 30 seconds.': () =>
        apiError(429, 'too_soon', 'A worker was killed less than 30 s ago', {
          'retry-after': '25',
        }),
      'Too many requests from your address.': () =>
        apiError(429, 'rate_limited', 'Too many requests', { 'retry-after': '60' }),
      'cannot be killed from the demo': () =>
        apiError(409, 'worker_not_killable', 'The worker cannot be killed'),
    };
    for (const [words, answer] of Object.entries(answers)) {
      const user = userEvent.setup();
      const view = renderTry({
        'GET /chaos/demo/stats': () => json(200, STATS),
        [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('running')),
        [`POST /chaos/demo/runs/${RUN_ID}/kill-worker`]: answer,
      });
      await openRun(user);
      await user.click(await screen.findByRole('button', { name: 'Kill worker' }));
      await waitFor(() => {
        expect(
          screen.getByText(new RegExp(words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))),
        ).toBeInTheDocument();
      });
      view.unmount();
    }
  });
});
