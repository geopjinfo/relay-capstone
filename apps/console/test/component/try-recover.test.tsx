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

// REQ-585: the Try page recovers a visitor's failed run, offers the email outage switch, and
// says when the demo is resetting its sample orders instead of letting a refund fail.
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

const PLAN = {
  outcome: 'eligible',
  restart: { node_id: 'confirm', step_seq: 1 },
  carried_step_count: 0,
  skipped_effects: [],
  gate: null,
  remaining_steps: 7,
  impact: { carried: [], runs_again: [], gates_asked_again: [], blocked: [] },
};

describe('#/try recovery and email outage (REQ-585)', () => {
  it('REQ-585: recovers a failed run with the visitor token and opens the new run', async () => {
    const user = userEvent.setup();
    const { calls, container } = renderTry({
      'GET /chaos/demo/stats': () => json(200, STATS),
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('failed')),
      [`GET /demo/runs/${RUN_ID}/recover`]: () => json(200, PLAN),
      [`POST /demo/runs/${RUN_ID}/recover`]: () =>
        json(202, { run_id: 'run_child', recovery_of: RUN_ID, status: 'queued' }),
      'GET /demo/runs/run_child': () => json(200, { ...runAs('queued'), run_id: 'run_child' }),
    });
    await openRun(user);
    const panel = await screen.findByRole('region', { name: 'Recover this run' });
    expect(panel).toHaveTextContent('A new run starts at confirm');
    expect(await axeViolations(container)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Recover' }));
    expect(await screen.findByRole('region', { name: 'Run run_child' })).toBeVisible();
    // The pressed button is gone with the old panel, so focus moves to the new run's heading.
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { level: 2, name: /Slow order fulfillment/ }),
      ).toHaveFocus();
    });
    const post = calls.find(
      (c) => c.method === 'POST' && c.path === `/demo/runs/${RUN_ID}/recover`,
    );
    expect(post?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(post?.body).toBe('{"confirm":true}');
  });

  it('REQ-585: a blocked plan offers no Recover and says why', async () => {
    const user = userEvent.setup();
    renderTry({
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('failed')),
      [`GET /demo/runs/${RUN_ID}/recover`]: () =>
        json(200, {
          outcome: 'ineligible',
          reason: 'unknown_dispatch_outcome',
          impact: {
            carried: [],
            runs_again: [],
            gates_asked_again: [],
            blocked: [{ node_id: 'confirm', step_seq: 1, badge: null }],
          },
        }),
    });
    await openRun(user);
    expect(await screen.findByText('Recovery is blocked.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Recover' })).not.toBeInTheDocument();
  });

  it('REQ-585: an already recovered run offers to open its child', async () => {
    const user = userEvent.setup();
    renderTry({
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('failed')),
      [`GET /demo/runs/${RUN_ID}/recover`]: () =>
        json(200, { outcome: 'existing_child', run_id: 'run_child' }),
      'GET /demo/runs/run_child': () => json(200, { ...runAs('running'), run_id: 'run_child' }),
    });
    await openRun(user);
    await user.click(await screen.findByRole('button', { name: 'Open the recovered run' }));
    expect(await screen.findByRole('region', { name: 'Run run_child' })).toBeVisible();
  });

  it('REQ-585: a refused recovery over the trial limit is explained, not shown as a code', async () => {
    const user = userEvent.setup();
    renderTry({
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('failed')),
      [`GET /demo/runs/${RUN_ID}/recover`]: () => json(200, PLAN),
      [`POST /demo/runs/${RUN_ID}/recover`]: () =>
        apiError(429, 'rate_limited', 'A demo visitor can start 2 runs an hour', {
          'retry-after': '3600',
        }),
    });
    await openRun(user);
    await user.click(await screen.findByRole('button', { name: 'Recover' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /trial limit of runs for this hour, and a recovery counts as one/,
    );
  });

  it('REQ-585: takes email down with the visitor token and says until when', async () => {
    const user = userEvent.setup();
    let down: string | null = null;
    const { calls } = renderTry({
      'GET /chaos/demo/stats': () => json(200, { ...STATS, email_down_until: down }),
      'POST /chaos/demo/email-outage': () => {
        down = '2026-12-08T10:00:45.000Z';
        return json(202, { email_down_until: down });
      },
    });
    const press = await screen.findByRole('button', { name: 'Take email down for 45 seconds' });
    await user.click(press);
    expect(await screen.findByText(/Email is down for everyone until/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Take email down for 45 seconds' })).toBeDisabled();
    const post = calls.find((c) => c.path === '/chaos/demo/email-outage');
    expect(post?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('REQ-585: a second outage within the minute is explained', async () => {
    const user = userEvent.setup();
    renderTry({
      'GET /chaos/demo/stats': () => json(200, { ...STATS, email_down_until: null }),
      'POST /chaos/demo/email-outage': () =>
        apiError(429, 'too_soon', 'Email went down less than a minute ago', {
          'retry-after': '20',
        }),
    });
    await user.click(await screen.findByRole('button', { name: 'Take email down for 45 seconds' }));
    expect(
      await screen.findByText(/Email went down less than a minute ago\. Try again/),
    ).toBeVisible();
  });

  it('REQ-585: while the demo resets its orders, starts wait and the page says so', async () => {
    renderTry({
      'GET /chaos/demo/stats': () => json(200, { ...STATS, orders_resetting: true }),
    });
    expect(await screen.findByText(/The demo is resetting its sample orders/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Start Slow order fulfillment' })).toBeDisabled();
  });

  it('REQ-585: without the switch or a reset the page shows neither', async () => {
    renderTry({ 'GET /chaos/demo/stats': () => json(200, STATS) });
    await screen.findByRole('region', { name: 'Crash test' });
    expect(screen.queryByRole('region', { name: 'Email outage' })).not.toBeInTheDocument();
    expect(screen.queryByText(/resetting its sample orders/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Slow order fulfillment' })).toBeEnabled();
  });

  it.each([
    [apiError(503, 'queue_full', 'busy', { 'retry-after': '60' }), /The demo is busy right now/],
    [
      apiError(409, 'source_job_active', 'still running'),
      /The run is still being worked on\. Try again once it settles\./,
    ],
  ])('REQ-585: a busy pool and a refusal are said in words (%#)', async (answer, words) => {
    const user = userEvent.setup();
    renderTry({
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('failed')),
      [`GET /demo/runs/${RUN_ID}/recover`]: () => json(200, PLAN),
      [`POST /demo/runs/${RUN_ID}/recover`]: () => answer.clone(),
    });
    await openRun(user);
    await user.click(await screen.findByRole('button', { name: 'Recover' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
  });

  it('REQ-585: a trial without recovery offers nothing on a failed run', async () => {
    const user = userEvent.setup();
    renderTry({
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('failed')),
    });
    await openRun(user);
    await screen.findByRole('heading', { level: 2, name: /Slow order fulfillment/ });
    await waitFor(() => {
      expect(screen.queryByText('Loading the recovery plan…')).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('region', { name: 'Recover this run' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('REQ-585: Recover waits while the demo resets its sample orders', async () => {
    const user = userEvent.setup();
    renderTry({
      'GET /chaos/demo/stats': () => json(200, { ...STATS, orders_resetting: true }),
      [`GET /demo/runs/${RUN_ID}`]: () => json(200, runAs('failed')),
      [`GET /demo/runs/${RUN_ID}/recover`]: () => json(200, PLAN),
    });
    await openRun(user);
    expect(await screen.findByRole('button', { name: 'Recover' })).toBeDisabled();
  });
});
