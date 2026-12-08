// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DemoRunList, DemoWorkflowList, Run } from '@relay/contract';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApiClient } from '../../src/api/api-fetch.js';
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
    // A 404 is an answer: the page asks once and stops.
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.filter((c) => c.path === '/chaos/demo/stats')).toHaveLength(1);
  });

  it('REQ-490: the button is off unless the run is running', async () => {
    const user = userEvent.setup();
    renderTry({
      'GET /chaos/demo/stats': () => json(200, STATS),
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('succeeded')),
    });
    await openRun(user);
    expect(await screen.findByRole('button', { name: 'Kill worker' })).toBeDisabled();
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
