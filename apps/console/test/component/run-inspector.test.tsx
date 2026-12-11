// @vitest-environment jsdom
import '../support/dom.js';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, Run } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { AttemptCompare } from '../../src/components/attempt-compare.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { toggleView } from '../../src/app/view.js';
import { openRun, renderConsole, renderSignedIn } from '../support/render.js';

const T0 = '2026-11-27T10:00:00.000Z';
const T1 = '2026-11-27T10:00:01.000Z';
const T2 = '2026-11-27T10:00:03.000Z';

const failed = runOf('wf_slow_fulfillment', {
  status: 'failed',
  steps_executed: 3,
  ai_tokens_used: 41,
  finished_at: T2,
  duration_ms: 3000,
  error: { code: 'upstream_http', message: 'order_action answered 503', node_id: 'fulfil' },
  steps: [
    stepOf({
      step_seq: 1,
      node_id: 'triage',
      type: 'ai',
      started_at: T0,
      finished_at: T1,
      duration_ms: 1000,
      tokens: { prompt: 30, completion: 11 },
      attempts: [
        {
          kind: 'ai_call',
          call: 1,
          prompt_version: 'p1',
          model_requested: 'mock-small',
          model_returned: 'mock-small',
          messages: [{ role: 'user', content: 'triage this' }],
          raw_text: '{"category":"x"}',
          validation_errors: ['category: not one of the allowed values'],
          tokens: { prompt: 15, completion: 5 },
          finish_reason: 'stop',
        },
        {
          kind: 'ai_call',
          call: 2,
          prompt_version: 'p1',
          model_requested: 'mock-small',
          model_returned: 'mock-small',
          messages: [{ role: 'user', content: 'repair' }],
          raw_text: '{"category":"travel"}',
          validation_errors: [],
          tokens: { prompt: 15, completion: 6 },
          finish_reason: 'stop',
        },
      ],
      output: { category: 'travel' },
    }),
    stepOf({
      step_seq: 2,
      node_id: 'is_large',
      type: 'condition',
      started_at: T1,
      finished_at: T1,
      duration_ms: 2,
      output: { result: true },
    }),
    stepOf({
      step_seq: 3,
      node_id: 'fulfil',
      type: 'order_action',
      status: 'failed',
      attempt: 3,
      started_at: T1,
      finished_at: T2,
      duration_ms: 2000,
      idempotency_key: 'run_1:fulfil',
      input: { order_id: 'o_1' },
      output: null,
      error: { code: 'upstream_http', message: 'order_action answered 503', status: 503 },
      attempts: [
        { kind: 'http_call', status: 503, replayed: false, error_code: 'upstream_http' },
        { kind: 'http_call', status: 503, replayed: false, error_code: 'upstream_http' },
        { kind: 'http_call', status: 503, replayed: false, error_code: 'upstream_http' },
      ],
    }),
  ],
});

const waiting = runOf('wf_expense_approval', {
  status: 'waiting_approval',
  steps_executed: 2,
  steps: [
    stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition', output: { result: true } }),
    stepOf({
      step_seq: 2,
      node_id: 'finance_gate',
      type: 'approval',
      status: 'waiting',
      approval_id: 'apr_9',
      output: null,
      finished_at: null,
      duration_ms: null,
    }),
  ],
});

const approval: Approval = {
  id: 'apr_9',
  run_id: 'run_1',
  workflow_id: 'wf_expense_approval',
  node_id: 'finance_gate',
  step_seq: 2,
  message: 'Expense of $250 needs approval',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  created_at: T0,
};

const runCalls = (calls: Recorded[]) =>
  calls
    .filter((c) => c.path.startsWith('/runs') || c.path.startsWith('/approvals'))
    .map((c) => `${c.method} ${c.path}`);
const timeline = () => screen.getByRole('table', { name: 'Step timeline' });

describe('run detail v2', () => {
  it('REQ-245: the title shows a long run id shortened in the middle and keeps it whole for screen readers', async () => {
    const id = 'run_01hx7k2m9q4w8e6r3t5y';
    renderSignedIn({
      hash: `#/runs/${id}`,
      routes: { [`GET /runs/${id}`]: () => json(200, { ...failed, run_id: id }) },
    });
    const heading = await screen.findByRole('heading', { level: 1, name: `Run ${id}` });
    expect(heading).toHaveTextContent('run_01hx…6r3t5y');
    expect(within(heading).getByTitle(id)).toBeInTheDocument();
  });

  it('REQ-245: a token tab keeps v1’s run page, markup and calls', async () => {
    const { calls } = renderConsole({
      hash: '#/runs/run_1?step=3',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    expect(await screen.findByRole('table', { name: 'Step trace' })).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Step timeline' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(runCalls(calls).every((c) => c === 'GET /runs/run_1')).toBe(true);
  });

  it('REQ-245: a session gets the two-row summary, the error callout and the timeline', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    await screen.findByRole('table', { name: 'Step timeline' });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Run run_1');
    expect(screen.getByRole('link', { name: failed.workflow_name })).toHaveAttribute(
      'href',
      '#/workflows/wf_slow_fulfillment',
    );
    expect(screen.getByText('Steps', { selector: 'dt' }).nextElementSibling).toHaveTextContent(
      `3 of ${String(failed.max_steps)}`,
    );
    const error = screen.getByRole('note', { name: 'Run error' });
    expect(error).toHaveTextContent('upstream_http: order_action answered 503');
    expect(within(error).getByRole('link', { name: 'Show step 3 (fulfil)' })).toHaveAttribute(
      'href',
      '#/runs/run_1?step=3',
    );
    const rows = within(timeline()).getAllByRole('row');
    // Header, three steps, and three attempt rows for the step sent three times (two AI calls too).
    expect(within(timeline()).getByRole('rowheader', { name: /^Step ?3$/ })).toBeInTheDocument();
    expect(
      within(timeline()).getByText('Attempt 3 of step 3: HTTP 503, upstream_http'),
    ).toBeInTheDocument();
    expect(
      within(timeline()).getByText('Attempt 1 of step 1: model call 1: 1 validation error'),
    ).toBeInTheDocument();
    expect(rows).toHaveLength(1 + 3 + 3 + 2);
    expect(screen.getByText('Pick a step to inspect it.')).toBeInTheDocument();
  });

  it('REQ-245: the run page reads as the app preview: eyebrow, status by the title, titled panels', async () => {
    renderSignedIn({
      hash: '#/runs/run_1?step=2',
      routes: {
        'GET /runs/run_1': () => json(200, failed),
        'GET /runs/run_1/version': () =>
          json(200, {
            run_id: 'run_1',
            workflow_id: failed.workflow_id,
            workflow_version: 3,
            current_version: 3,
          }),
      },
    });
    await screen.findByRole('table', { name: 'Step timeline' });
    const header = document.getElementById('run-title')?.closest('[data-page-header]');
    if (!(header instanceof HTMLElement)) throw new Error('no page header');
    // The eyebrow names the workflow; the status sits beside the title, not in a row below.
    const eyebrow = header.querySelector('[data-eyebrow]');
    if (!(eyebrow instanceof HTMLElement)) throw new Error('no eyebrow');
    expect(within(eyebrow).getByRole('link', { name: failed.workflow_name })).toBeVisible();
    expect(await within(eyebrow).findByText('Ran on v3')).toBeVisible();
    expect(within(header).getByText('Failed')).toBeVisible();
    for (const name of ['What happened', 'Timeline', 'Trigger input', 'Graph']) {
      const heading = screen.getByRole('heading', { level: 2, name });
      expect(heading.closest('[data-panel]')).not.toBeNull();
    }
    expect(screen.getByText(/Bars to scale\./)).toBeVisible();
    // The open step has its own panel bar with the close link, and trigger input is open.
    const step = screen.getByRole('region', { name: /^Step 2: / });
    expect(within(step).getByRole('link', { name: 'Close step 2' })).toHaveAttribute(
      'href',
      '#/runs/run_1',
    );
    expect(screen.getByRole('group', { name: 'Trigger input' })).toBeVisible();
    expect(document.querySelector('[data-fact-strip]')).toHaveClass('gap-px', 'bg-border');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-308: on the whole v2 run page the run error leads once', async () => {
    renderSignedIn({
      hash: '#/runs/run_1?step=3',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    await screen.findByRole('table', { name: 'Step timeline' });
    expect(
      screen.getAllByRole('heading', { name: 'The service answered with an error.' }),
    ).toHaveLength(1);
    expect(screen.getAllByRole('note', { name: 'Run error' })).toHaveLength(1);
  });

  it('REQ-285: a run links the step that called it and the runs it called', async () => {
    const linked = {
      ...failed,
      parent_run: { run_id: 'run_parent', step_seq: 2 },
      child_runs: [
        { run_id: 'run_kid', step_seq: 1, workflow_id: 'provision_accounts', status: 'succeeded' },
      ],
    };
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, linked) },
    });
    await screen.findByRole('table', { name: 'Step timeline' });
    expect(screen.getByRole('link', { name: 'run_parent' })).toHaveAttribute(
      'href',
      '#/runs/run_parent?step=2',
    );
    expect(screen.getByText(/Called by step 2 of/)).toBeInTheDocument();
    const called = screen.getByRole('list', { name: 'Called runs' });
    expect(within(called).getByRole('link', { name: 'provision_accounts' })).toHaveAttribute(
      'href',
      '#/runs/run_kid',
    );
    expect(within(called).getByText('Step 1')).toBeInTheDocument();
    expect(await axeViolations(called)).toEqual([]);
  });

  it('REQ-384: a tenant run names its tenant, and the Developer view lists the swapped secrets', async () => {
    const tenanted = {
      ...failed,
      secret_binding: {
        tenant: 'acme',
        aliases: { STRIPE_KEY: 'STRIPE_KEY_ACME', API_TOKEN: 'API_TOKEN' },
      },
    };
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, tenanted) },
    });
    await openRun('run_1');
    const tenant = (await screen.findByText('Tenant', { selector: 'dt' })).nextElementSibling;
    expect(tenant).toHaveTextContent(/^acme/);
    expect(tenant).toHaveTextContent('API_TOKEN, STRIPE_KEY from STRIPE_KEY_ACME');
    act(() => {
      if (toggleView() !== 'simple') toggleView();
    });
    try {
      expect(tenant).toHaveTextContent(/^acme$/);
    } finally {
      act(() => {
        if (toggleView() !== 'developer') toggleView();
      });
    }
  });

  it('REQ-384: a run with no tenant binding shows no tenant', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    await openRun('run_1');
    expect(screen.queryByText('Tenant', { selector: 'dt' })).toBeNull();
  });

  it('REQ-285: a run with no links shows no call section', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    await screen.findByRole('table', { name: 'Step timeline' });
    expect(screen.queryByRole('list', { name: 'Called runs' })).toBeNull();
    expect(screen.queryByText(/Called by step/)).toBeNull();
  });

  it('REQ-245: a step link opens the inspector from the URL, with tabs and focus', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    await screen.findByRole('table', { name: 'Step timeline' });
    await user.click(within(timeline()).getByRole('link', { name: /^Step ?3$/ }));
    expect(window.location.hash).toBe('#/runs/run_1?step=3');
    const title = await screen.findByRole('heading', { name: 'Step 3: fulfil (order_action)' });
    await waitFor(() => {
      expect(title).toHaveFocus();
    });
    expect(
      within(timeline())
        .getByRole('link', { name: /^Step ?3$/ })
        .closest('tr'),
    ).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('note', { name: 'Step error' })).toHaveTextContent(
      '(upstream HTTP 503)',
    );
    const tabs = screen.getByRole('tablist', { name: 'Step 3 details' });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['Overview', 'Input and output', 'Attempts', 'JSON']);
    await user.click(within(tabs).getByRole('tab', { name: 'Attempts' }));
    expect(screen.getByRole('table', { name: 'Send attempts' })).toBeInTheDocument();
    await user.click(within(tabs).getByRole('tab', { name: 'Input and output' }));
    const input = screen.getByRole('group', { name: 'Input of step 3' });
    expect(within(input).getByText('Order ID', { selector: 'dt' })).toBeVisible();
    expect(within(input).getByText('o_1', { selector: 'dd *' })).toBeVisible();
    await user.click(within(tabs).getByRole('tab', { name: 'JSON' }));
    expect(screen.getByLabelText('Input of step 3 as JSON')).toHaveTextContent('"order_id": "o_1"');
    // Opening a step reads nothing new: the run already holds it. The page's own version note
    // (REQ-374) reads once, whatever step is open, and the failed step's Retries card (REQ-386)
    // reads its explanation once.
    const reads = runCalls(calls);
    const extras = ['GET /runs/run_1/version', 'GET /runs/run_1/steps/3/retries'];
    for (const extra of extras)
      expect(reads.filter((c) => c === extra).length).toBeLessThanOrEqual(1);
    expect(reads.filter((c) => !extras.includes(c)).every((c) => c === 'GET /runs/run_1')).toBe(
      true,
    );
  });

  it('REQ-245: an AI step shows its model calls and tokens on the AI tab', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/runs/run_1?step=1',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    const tabs = await screen.findByRole('tablist', { name: 'Step 1 details' });
    await user.click(within(tabs).getByRole('tab', { name: 'AI' }));
    expect(
      screen.getByText('30 prompt + 11 completion = 41', { exact: false }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Call 2 (repair)' })).toBeInTheDocument();
  });

  it('REQ-245: a condition step shows its result, and a step not in the run says so', async () => {
    const { unmount } = renderSignedIn({
      hash: '#/runs/run_1?step=2',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    expect(
      await screen.findByText(
        (_, el) => el?.tagName === 'P' && /^Result true/.test(el.textContent),
      ),
    ).toBeInTheDocument();
    unmount();
    renderSignedIn({
      hash: '#/runs/run_1?step=9',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    expect(await screen.findByText(/Step 9 isn.t in this run yet\./)).toBeInTheDocument();
    // Framed like an open step, so the pair under the timeline keeps its shape (D-2352).
    expect(
      screen.getByRole('heading', { level: 2, name: 'Step 9' }).closest('[data-panel]'),
    ).not.toBeNull();
  });

  it('REQ-245: a waiting run is approved inline, after a confirm, and says so', async () => {
    const user = userEvent.setup();
    let run: Run = waiting;
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => json(200, run),
        'GET /approvals/apr_9': () => json(200, approval),
        'POST /approvals/apr_9/approve': () => {
          run = { ...waiting, status: 'running' };
          return json(200, {
            ...approval,
            status: 'approved',
            decided_by: 'demo-approver',
            decided_at: T1,
            run_status: 'running',
          });
        },
      },
    });
    const callout = await screen.findByRole('note', { name: 'Waiting for approval' });
    expect(callout).toHaveTextContent('Waiting for approval at gate finance_gate (step 2).');
    await user.click(await within(callout).findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_9?' });
    await user.type(within(dialog).getByRole('textbox', { name: 'Comment (optional)' }), 'ok');
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(runCalls(calls)).toContain('POST /approvals/apr_9/approve');
    });
    const sent = calls.find((c) => c.path === '/approvals/apr_9/approve');
    expect(sent?.body).toBe(JSON.stringify({ comment: 'ok' }));
    await waitFor(() => {
      expect(screen.queryByRole('note', { name: 'Waiting for approval' })).not.toBeInTheDocument();
    });
    // The line saying what happened outlives the gate's callout, and keeps focus.
    const said = screen.getByText('Approved. The run continues when a worker picks it up.');
    expect(said).toHaveFocus();
  });

  it('REQ-245: a decision the api refuses shows its error and keeps the buttons', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => json(200, waiting),
        'GET /approvals/apr_9': () => json(200, approval),
        'POST /approvals/apr_9/approve': () =>
          apiError(403, 'forbidden', 'This role can’t decide approvals.'),
      },
    });
    const callout = await screen.findByRole('note', { name: 'Waiting for approval' });
    await user.click(await within(callout).findByRole('button', { name: 'Approve' }));
    await user.click(
      within(await screen.findByRole('alertdialog', { name: 'Approve apr_9?' })).getByRole(
        'button',
        { name: 'Approve' },
      ),
    );
    expect(await within(callout).findByRole('alert')).toHaveTextContent(
      'This role can’t decide approvals.',
    );
    expect(within(callout).getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('REQ-245: a delayed step says when it resumes', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () =>
          json(200, {
            ...waiting,
            status: 'running',
            steps: [
              stepOf({
                step_seq: 1,
                node_id: 'cool_off',
                type: 'delay',
                status: 'waiting',
                resume_at: T2,
                finished_at: null,
                duration_ms: null,
              }),
            ],
          }),
      },
    });
    const note = await screen.findByRole('note', { name: 'Waiting' });
    expect(note).toHaveTextContent('(cool_off) waits until');
    expect(within(note).getByRole('link', { name: '1' })).toHaveAttribute(
      'href',
      '#/runs/run_1?step=1',
    );
  });

  it('REQ-245: an approval someone else decided says so instead of an error', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => json(200, waiting),
        'GET /approvals/apr_9': () => json(200, approval),
        'POST /approvals/apr_9/reject': () =>
          apiError(409, 'approval_already_decided', 'already decided'),
      },
    });
    const callout = await screen.findByRole('note', { name: 'Waiting for approval' });
    await user.click(await within(callout).findByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Reject apr_9?' });
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(await screen.findByText('Someone already decided this approval.')).toBeInTheDocument();
    expect(within(callout).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('REQ-245: a step waiting to retry is named in a callout', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () =>
          json(200, {
            ...failed,
            status: 'running',
            error: null,
            finished_at: null,
            duration_ms: null,
            steps: [
              stepOf({
                step_seq: 1,
                node_id: 'fulfil',
                type: 'order_action',
                status: 'retry_wait',
                attempt: 2,
                finished_at: null,
                duration_ms: null,
                next_attempt_at: T2,
              }),
            ],
          }),
      },
    });
    const note = await screen.findByRole('note', { name: 'Retrying' });
    expect(note).toHaveTextContent('failed attempt 2 and retries');
  });

  it('REQ-307: the v2 timeline names step states in plain words', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () =>
          json(200, {
            ...failed,
            status: 'running',
            error: null,
            finished_at: null,
            duration_ms: null,
            steps: [
              stepOf({
                step_seq: 1,
                node_id: 'lookup',
                type: 'http_request',
                status: 'dispatching',
                finished_at: null,
              }),
              stepOf({
                step_seq: 2,
                node_id: 'fulfil',
                type: 'order_action',
                status: 'retry_wait',
                finished_at: null,
              }),
            ],
          }),
      },
    });
    const rows = within(await screen.findByRole('table')).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Sending');
    expect(rows[2]).toHaveTextContent('Retrying');
    expect(rows[1]).not.toHaveTextContent('dispatching');
  });

  it('REQ-245: two attempts of a step compare as a JSON diff', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/runs/run_1?step=1',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    const tabs = await screen.findByRole('tablist', { name: 'Step 1 details' });
    await user.click(within(tabs).getByRole('tab', { name: 'Attempts' }));
    const diff = screen.getByRole('table', { name: 'Attempt 1 and attempt 2' });
    expect(
      within(diff)
        .getByRole('rowheader', { name: /^output\.category ?\(changed\)$/ })
        .closest('tr'),
    ).toHaveTextContent('"x""travel"');
    expect(within(diff).getByRole('rowheader', { name: 'model' })).toBeInTheDocument();
    await user.selectOptions(screen.getByRole('combobox', { name: 'With' }), '0');
    expect(screen.getByRole('table', { name: 'Attempt 1 and attempt 1' })).toBeInTheDocument();
  });

  it('REQ-245: past 200 steps the timeline zooms to a window and caps the rows', async () => {
    const base = Date.parse(T0);
    const many = Array.from({ length: 450 }, (_, i) =>
      stepOf({
        step_seq: i + 1,
        node_id: `n${String(i + 1)}`,
        type: 'delay',
        started_at: new Date(base + i * 1000).toISOString(),
        finished_at: new Date(base + i * 1000 + 500).toISOString(),
        duration_ms: 500,
      }),
    );
    renderSignedIn({
      hash: '#/runs/run_1?step=440',
      routes: {
        'GET /runs/run_1': () =>
          json(200, {
            ...failed,
            error: null,
            status: 'succeeded',
            started_at: T0,
            finished_at: new Date(base + 450_000).toISOString(),
            steps: many,
          }),
      },
    });
    await screen.findByRole('table', { name: 'Step timeline' });
    expect(
      screen.getByText('Showing the first 200 of 450 steps in this range of 450.', {
        exact: false,
      }),
    ).toBeInTheDocument();
    // 200 rows in the window, plus the open step, plus the header row.
    expect(within(timeline()).getAllByRole('row')).toHaveLength(202);
    expect(within(timeline()).getByRole('link', { name: /^Step ?440$/ })).toBeInTheDocument();
    const from = screen.getByRole('slider', { name: 'Zoom from, percent of the run' });
    fireEvent.change(from, { target: { value: '99' } });
    expect(screen.getByText(/Showing \d+ of 450 steps in this range\./)).toBeInTheDocument();
    expect(within(timeline()).getAllByRole('row').length).toBeLessThan(20);
  });

  it('REQ-245, REQ-256: the run detail with an open step has no axe violations', async () => {
    renderSignedIn({
      hash: '#/runs/run_1?step=3',
      routes: { 'GET /runs/run_1': () => json(200, failed) },
    });
    await screen.findByRole('heading', { name: 'Step 3: fulfil (order_action)' });
    expect(await axeViolations(document.body)).toEqual([]);
  });
});

describe('attempt compare', () => {
  it('REQ-245: until the reader picks, the comparison follows the last two attempts', () => {
    const send = (status: number) => ({ kind: 'http_call' as const, status, replayed: false });
    const view = render(<AttemptCompare attempts={[send(503)]} stepSeq={4} />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    view.rerender(<AttemptCompare attempts={[send(503), send(502)]} stepSeq={4} />);
    expect(screen.getByRole('table', { name: 'Attempt 1 and attempt 2' })).toBeInTheDocument();
    view.rerender(<AttemptCompare attempts={[send(503), send(502), send(200)]} stepSeq={4} />);
    expect(screen.getByRole('table', { name: 'Attempt 2 and attempt 3' })).toBeInTheDocument();
  });
});
