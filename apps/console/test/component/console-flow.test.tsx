// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import type { Approval, Run, RunStatus } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { runOf, SEEDS, stepOf, summaryFor, summaryOf } from '../support/fixtures.js';
import { renderConsole } from '../support/render.js';

/**
 * A stateful stand-in for the api and worker, enough to walk the demo's console scenes:
 * runs are "triggered through the API" by the test, and the test plays the worker.
 */
function demoWorld() {
  const runs = new Map<string, Run>();
  const approvals = new Map<string, Approval>();
  const set = (runId: string, patch: Partial<Run>): void => {
    const run = runs.get(runId);
    if (run) runs.set(runId, { ...run, ...patch });
  };
  const trigger = (runId: string, amount: number): void => {
    const approvalId = `apr_${runId}`;
    runs.set(
      runId,
      runOf('wf_expense_approval', {
        run_id: runId,
        status: 'waiting_approval',
        input: { amount, employee: 'sam' },
        steps_executed: 2,
        steps: [
          stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition', output: { result: true } }),
          stepOf({
            step_seq: 2,
            node_id: 'finance_gate',
            type: 'approval',
            status: 'waiting',
            approval_id: approvalId,
            output: null,
            finished_at: null,
            duration_ms: null,
          }),
        ],
      }),
    );
    approvals.set(approvalId, {
      id: approvalId,
      run_id: runId,
      workflow_id: 'wf_expense_approval',
      node_id: 'finance_gate',
      step_seq: 2,
      message: `Expense of ${String(amount)} USD needs finance approval`,
      status: 'pending',
      decided_by: null,
      decided_at: null,
      created_at: '2026-11-27T10:00:00.000Z',
    });
  };
  const decide =
    (decision: 'approve' | 'reject'): Responder =>
    (call) => {
      const id = call.path.split('/')[2] ?? '';
      const approval = approvals.get(id);
      if (!approval || approval.status !== 'pending') {
        return apiError(409, 'approval_already_decided', 'already decided');
      }
      const decided: Approval = {
        ...approval,
        status: decision === 'approve' ? 'approved' : 'rejected',
      };
      approvals.set(id, decided);
      let status: RunStatus = 'waiting_approval';
      if (decision === 'reject') {
        status = 'cancelled';
        set(approval.run_id, {
          status,
          error: { code: 'approval_rejected', message: `approval ${id} was rejected` },
        });
      }
      return json(200, { ...decided, run_status: status });
    };
  const routes: Record<string, Responder> = {
    'GET /workflows': () =>
      json(
        200,
        SEEDS.map((s) => summaryFor(s.id)),
      ),
    'GET /approvals?status=pending': () =>
      json(
        200,
        [...approvals.values()].filter((a) => a.status === 'pending'),
      ),
    'GET /runs?workflowId=wf_expense_approval': () =>
      json(200, { runs: [...runs.values()].map(summaryOf).reverse(), next_cursor: null }),
  };
  for (const id of ['run_a', 'run_b']) {
    routes[`GET /runs/${id}`] = () => {
      const run = runs.get(id);
      return run ? json(200, run) : apiError(404, 'not_found', 'no run');
    };
    routes[`POST /approvals/apr_${id}/approve`] = decide('approve');
    routes[`POST /approvals/apr_${id}/reject`] = decide('reject');
  }
  /** The worker claims an approved run and finishes it. */
  const work = (): void => {
    for (const a of approvals.values()) {
      if (a.status === 'approved') {
        set(a.run_id, {
          status: 'succeeded',
          steps_executed: 3,
          finished_at: '2026-11-27T10:01:00.000Z',
        });
      }
    }
  };
  return { routes, trigger, work };
}

async function tabTo(user: UserEvent, target: HTMLElement): Promise<void> {
  for (let i = 0; i < 40 && document.activeElement !== target; i += 1) await user.tab();
  expect(target).toHaveFocus();
}

describe('console demo flow, keyboard only', () => {
  it('REQ-033: approve a 250 USD expense to succeeded and reject another to cancelled; REQ-041: all by keyboard', async () => {
    const user = userEvent.setup();
    const world = demoWorld();
    world.trigger('run_a', 250);
    world.trigger('run_b', 250);
    renderConsole({ hash: '#/workflows', routes: world.routes });

    // Scene 1: the seeds are listed; on to the expense workflow's runs.
    await tabTo(user, await screen.findByRole('link', { name: 'Runs of wf_expense_approval' }));
    await user.keyboard('{Enter}');
    expect(
      await screen.findByRole('heading', { name: 'Runs of wf_expense_approval' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'run_a' })).toBeInTheDocument();

    // Pending approvals: approve run_a, reject run_b.
    await tabTo(user, screen.getByRole('link', { name: 'Approvals' }));
    await user.keyboard('{Enter}');
    await tabTo(user, await screen.findByRole('button', { name: 'Approve apr_run_a' }));
    await user.keyboard('{Enter}');
    await screen.findByText('Approved apr_run_a. The run resumes when a worker picks it up.');
    // Focus moved on to the next pending row, so reject is one Tab away.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve apr_run_b' })).toHaveFocus();
    });
    await user.tab();
    expect(screen.getByRole('button', { name: 'Reject apr_run_b' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('No pending approvals.')).toBeInTheDocument();

    // The worker resumes the approved run; its page shows succeeded.
    world.work();
    window.location.hash = '#/runs/run_a';
    expect(await screen.findByText('Run status: succeeded')).toBeInTheDocument();
    window.location.hash = '#/runs/run_b';
    expect(await screen.findByText('Run status: cancelled')).toBeInTheDocument();
    expect(screen.getByRole('note', { name: 'Run error' })).toHaveTextContent('approval_rejected');
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
