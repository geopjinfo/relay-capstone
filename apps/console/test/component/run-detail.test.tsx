// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { onlineManager } from '@tanstack/react-query';
import type { Run } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { renderConsole } from '../support/render.js';

afterEach(() => {
  vi.useRealTimers();
});

function fact(term: string, root: HTMLElement = document.body): string | null {
  return within(root).getByText(term, { selector: 'dt' }).nextElementSibling?.textContent ?? null;
}

const expense = runOf('wf_expense_approval', {
  status: 'waiting_approval',
  steps_executed: 2,
  ai_tokens_used: 0,
  steps: [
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
    stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition', output: { result: true } }),
  ],
});

const at = (run: Run) => ({
  hash: `#/runs/${run.run_id}`,
  routes: { [`GET /runs/${run.run_id}`]: () => json(200, run) },
});

describe('run detail', () => {
  it('REQ-031: the header shows status, workflow, steps against the cap and AI tokens', async () => {
    renderConsole(at(expense));
    await screen.findByRole('table', { name: 'Step trace' });
    expect(fact('Status')).toBe('waiting_approval');
    expect(fact('Workflow')).toBe('wf_expense_approval');
    expect(fact('Steps')).toBe(`2 of ${String(expense.max_steps)}`);
    expect(fact('AI tokens')).toBe('0');
  });

  it('REQ-031: one row per step in step_seq order with node, type, status, attempt and timing', async () => {
    renderConsole(at(expense));
    const table = await screen.findByRole('table', { name: 'Step trace' });
    const rows = within(table).getAllByRole('row').slice(1);
    const cells = rows.map((r) =>
      within(r)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    );
    expect(cells.map((c) => c.slice(0, 4))).toEqual([
      ['is_large', 'condition', 'succeeded', '1'],
      ['finance_gate', 'approval', 'waiting', '1'],
    ]);
    expect(rows[0]).toHaveTextContent('12 ms');
    expect(rows[1]).toHaveTextContent('not finished');
  });

  it('REQ-031: selecting a step shows its input, output and error as JSON', async () => {
    const user = userEvent.setup();
    const failed = runOf('wf_slow_fulfillment', {
      status: 'failed',
      error: { code: 'upstream_http', message: 'warehouse said 500', node_id: 'reserve' },
      steps: [
        stepOf({
          step_seq: 1,
          node_id: 'reserve',
          type: 'http_request',
          status: 'failed',
          input: {
            url: 'http://localhost:9210/warehouse/reserve',
            headers: { Authorization: '[Redacted]' },
          },
          output: null,
          error: { code: 'upstream_http', message: 'warehouse said 500', status: 500 },
        }),
      ],
    });
    renderConsole(at(failed));
    await user.click(await screen.findByRole('button', { name: 'Show step 1, reserve' }));
    expect(screen.getByRole('button', { name: 'Show step 1, reserve' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByLabelText('Input of step 1')).toHaveTextContent(
      '"url": "http://localhost:9210/warehouse/reserve"',
    );
    expect(screen.getByLabelText('Output of step 1')).toHaveTextContent('none');
    expect(screen.getByLabelText('Error of step 1')).toHaveTextContent('"status": 500');
    expect(screen.getByRole('note', { name: 'Run error' })).toHaveTextContent(
      'upstream_http: warehouse said 500',
    );
  });

  it('REQ-031: a side-effect step shows its key and every send attempt with status, code and replayed', async () => {
    const user = userEvent.setup();
    const run = runOf('wf_expense_approval', {
      steps: [
        stepOf({
          step_seq: 3,
          node_id: 'notify_finance',
          type: 'notify',
          attempt: 2,
          idempotency_key: 'run_1:3',
          attempts: [
            { kind: 'http_call', status: null, replayed: false, error_code: 'upstream_timeout' },
            { kind: 'http_call', status: 200, replayed: true },
          ],
        }),
      ],
    });
    renderConsole(at(run));
    await user.click(await screen.findByRole('button', { name: 'Show step 3, notify_finance' }));
    expect(fact('Idempotency key')).toBe('run_1:3');
    const sends = within(screen.getByRole('table', { name: 'Send attempts' }))
      .getAllByRole('row')
      .slice(1);
    expect(sends.map((r) => r.textContent)).toEqual([
      '1no responseupstream_timeoutno',
      '2200noneyes',
    ]);
  });

  it('REQ-031: a waiting approval step links to the pending approvals', async () => {
    const user = userEvent.setup();
    renderConsole(at(expense));
    await user.click(await screen.findByRole('button', { name: 'Show step 2, finance_gate' }));
    expect(screen.getByRole('link', { name: 'Pending approval apr_9' })).toHaveAttribute(
      'href',
      '#/approvals',
    );
  });

  it('REQ-031: a condition shows its result and the node it went to', async () => {
    const user = userEvent.setup();
    renderConsole(at(expense));
    await user.click(await screen.findByRole('button', { name: 'Show step 1, is_large' }));
    const node = runOf('wf_expense_approval').definition.nodes.find((n) => n.id === 'is_large');
    expect(screen.getByText(/went to/)).toHaveTextContent(
      `Result true, went to ${node?.on_true ?? ''}.`,
    );
  });

  it('REQ-031: retry_wait shows next_attempt_at and a waiting delay shows resume_at', async () => {
    const user = userEvent.setup();
    const run = runOf('wf_slow_fulfillment', {
      steps: [
        stepOf({
          step_seq: 1,
          node_id: 'reserve',
          type: 'http_request',
          status: 'retry_wait',
          next_attempt_at: '2026-11-27T10:00:04.000Z',
        }),
        stepOf({
          step_seq: 2,
          node_id: 'wait',
          type: 'delay',
          status: 'waiting',
          resume_at: '2026-11-27T10:01:00.000Z',
        }),
      ],
    });
    renderConsole(at(run));
    await user.click(await screen.findByRole('button', { name: 'Show step 1, reserve' }));
    expect(screen.getByTitle('2026-11-27T10:00:04.000Z (UTC)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show step 2, wait' }));
    expect(fact('Resumes at')).not.toBeNull();
    expect(screen.getByTitle('2026-11-27T10:01:00.000Z (UTC)')).toBeInTheDocument();
  });

  it.each([
    ['wf_runaway', 'max_steps_exceeded', 'failed', 'step cap of 25 reached'],
    ['wf_expense_approval', 'approval_rejected', 'cancelled', 'approval apr_1 was rejected'],
  ] as const)('REQ-031: a %s run shows %s', async (workflowId, code, status, message) => {
    renderConsole(at(runOf(workflowId, { status, error: { code, message } })));
    expect(await screen.findByRole('note', { name: 'Run error' })).toHaveTextContent(
      `${code}: ${message}`,
    );
  });

  it('REQ-036: polls every 2 s while active and stops once terminal; REQ-041: announces the change', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    let n = 0;
    const { calls } = renderConsole({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => {
          n += 1;
          return json(
            200,
            runOf('wf_expense_approval', { status: n < 3 ? 'running' : 'succeeded' }),
          );
        },
      },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByText('Run status: running')).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1980);
    });
    expect(n).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(n).toBe(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByText('Run status: succeeded')).toHaveAttribute('aria-live', 'polite');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      // focusManager listens on window; onlineManager only acts on a change, so go offline first.
      window.dispatchEvent(new Event('visibilitychange'));
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(calls).toHaveLength(3);
  });

  it('REQ-036: an unknown run shows the 404 and is not polled again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const { calls } = renderConsole({
      hash: '#/runs/run_typo',
      routes: { 'GET /runs/run_typo': () => apiError(404, 'not_found', 'run run_typo not found') },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('run run_typo not found');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(calls).toHaveLength(1);
  });

  it('REQ-049: shows loading while the run is first fetched', () => {
    renderConsole(at(expense));
    expect(screen.getByRole('status')).toHaveTextContent('Loading...');
  });

  it('REQ-084: the run page with a step open has no axe violations', async () => {
    const user = userEvent.setup();
    renderConsole(at(expense));
    await user.click(await screen.findByRole('button', { name: 'Show step 1, is_large' }));
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-142: shows the definition snapshot the run started on, folded, with the secret redacted', async () => {
    const user = userEvent.setup();
    const triage = runOf('wf_support_triage', { steps: [] });
    renderConsole(at(triage));
    const summary = await screen.findByText('Definition snapshot', { selector: 'summary' });
    const panel = screen.getByRole('group', { name: 'Definition snapshot' });
    expect(panel).not.toBeVisible();
    await user.click(summary);
    expect(panel).toBeVisible();
    expect(panel).toHaveTextContent('"entry": "classify"');
    expect(panel).toHaveTextContent('"secret": "[Redacted]"');
    expect(panel).not.toHaveTextContent('whsec_');
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
