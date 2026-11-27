// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, Run, RunStatus } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { renderConsole } from '../support/render.js';

const T = '2026-11-27T10:00:05.000Z';

function approvalFor(runId: string): Approval {
  return {
    id: `apr_${runId}`,
    run_id: runId,
    workflow_id: 'wf_expense_approval',
    node_id: 'finance_gate',
    step_seq: 2,
    message: 'Expense needs finance approval',
    status: 'pending',
    decided_by: null,
    decided_at: null,
    created_at: '2026-11-27T10:00:00.000Z',
  };
}

/** A run the fake api holds; cancel answers the way the api does for the given mode. */
function world(start: Run, mode: '200' | '202' | '409', opts: { hold?: Promise<void> } = {}) {
  let run = start;
  return {
    current: () => run,
    finish: (status: RunStatus) => {
      run = { ...run, status };
    },
    routes: {
      'GET /runs/run_1': () => json(200, run),
      'GET /approvals?status=pending': () => json(200, []),
      'POST /runs/run_1/cancel': async () => {
        await opts.hold;
        if (mode === '409') return apiError(409, 'run_already_terminal', 'run run_1 already ended');
        if (mode === '200') {
          run = {
            ...run,
            status: 'cancelled',
            cancel_requested_at: T,
            error: { code: 'cancelled', message: 'cancelled by request' },
          };
          return json(200, { run_id: 'run_1', status: 'cancelled', cancel_requested_at: T });
        }
        run = { ...run, cancel_requested_at: T };
        return json(202, { run_id: 'run_1', status: run.status, cancel_requested_at: T });
      },
    },
  };
}

describe('cancel run', () => {
  it.each<RunStatus>(['queued', 'running', 'waiting_approval'])(
    'REQ-035: shows cancel while %s',
    async (status) => {
      renderConsole({
        hash: '#/runs/run_1',
        routes: world(runOf('wf_slow_fulfillment', { status }), '200').routes,
      });
      expect(await screen.findByRole('button', { name: 'Cancel run' })).toBeEnabled();
    },
  );

  it.each<RunStatus>(['succeeded', 'failed', 'cancelled'])(
    'REQ-035: hides cancel once %s',
    async (status) => {
      renderConsole({
        hash: '#/runs/run_1',
        routes: world(runOf('wf_slow_fulfillment', { status }), '200').routes,
      });
      await screen
        .findByRole('table', { name: 'Step trace' })
        .catch(() => screen.findByText('No steps yet.'));
      expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    },
  );

  it('REQ-035: a 200 posts once with no body and shows the run cancelled', async () => {
    const user = userEvent.setup();
    const w = world(runOf('wf_expense_approval', { status: 'waiting_approval' }), '200');
    const { calls } = renderConsole({ hash: '#/runs/run_1', routes: w.routes });
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    expect(await screen.findByText('The run was cancelled.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => [c.path, c.body])).toEqual([['/runs/run_1/cancel', null]]);
  });

  it('REQ-035: a 202 shows "cancel requested" until the run reaches cancelled', async () => {
    const user = userEvent.setup();
    const w = world(runOf('wf_slow_fulfillment', { status: 'running' }), '202');
    renderConsole({ hash: '#/runs/run_1', routes: w.routes });
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    expect(
      await screen.findByText('Cancel requested. The run stops at its next checkpoint.'),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Cancel run' })).toBeDisabled();
    });
    w.finish('cancelled');
    // The 2 s poll picks up the worker's end of the run; the stale "requested" note goes.
    expect(
      await screen.findByText('Run status: cancelled', {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    expect(
      screen.queryByText('Cancel requested. The run stops at its next checkpoint.'),
    ).not.toBeInTheDocument();
  }, 10_000);

  it('REQ-035: the api answer decides the note even if the refetch fails', async () => {
    const user = userEvent.setup();
    const w = world(runOf('wf_slow_fulfillment', { status: 'running' }), '200');
    let gets = 0;
    const routes = {
      ...w.routes,
      'GET /runs/run_1': () => {
        gets += 1;
        return gets === 1 ? json(200, w.current()) : apiError(500, 'internal', 'boom');
      },
    };
    renderConsole({ hash: '#/runs/run_1', routes });
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    expect(await screen.findByText('The run was cancelled.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
  });

  it('REQ-041: focus moves to the outcome after the button goes away', async () => {
    const user = userEvent.setup();
    const w = world(runOf('wf_slow_fulfillment', { status: 'running' }), '200');
    renderConsole({ hash: '#/runs/run_1', routes: w.routes });
    const button = await screen.findByRole('button', { name: 'Cancel run' });
    button.focus();
    await user.keyboard('{Enter}');
    await screen.findByText('The run was cancelled.');
    await waitFor(() => {
      expect(screen.getByText('The run was cancelled.')).toHaveFocus();
    });
  });

  it('REQ-034: a 409 on cancel shows "already finished", not an error', async () => {
    const user = userEvent.setup();
    const w = world(runOf('wf_slow_fulfillment', { status: 'running' }), '409');
    const { calls } = renderConsole({ hash: '#/runs/run_1', routes: w.routes });
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    expect(await screen.findByText('The run had already finished.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // The run is read again so the page shows how it actually ended.
    await waitFor(() => {
      expect(
        calls.filter((c) => c.method === 'GET' && c.path === '/runs/run_1').length,
      ).toBeGreaterThanOrEqual(2);
    });
  });

  it('REQ-034: the button is disabled in flight, so a double click sends one request', async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const user = userEvent.setup();
    const w = world(runOf('wf_slow_fulfillment', { status: 'running' }), '202', { hold });
    const { calls } = renderConsole({ hash: '#/runs/run_1', routes: w.routes });
    const button = await screen.findByRole('button', { name: 'Cancel run' });
    await user.dblClick(button);
    expect(screen.getByRole('button', { name: 'Cancelling...' })).toBeDisabled();
    release();
    await screen.findByText('Cancel requested. The run stops at its next checkpoint.');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('REQ-035: cancelling a waiting run refreshes the pending approvals', async () => {
    const user = userEvent.setup();
    const w = world(runOf('wf_expense_approval', { status: 'waiting_approval' }), '200');
    let pending: Approval[] = [approvalFor('run_1')];
    const routes: Record<string, Responder> = {
      ...w.routes,
      'GET /approvals?status=pending': () => json(200, pending),
      'POST /runs/run_1/cancel': async () => {
        pending = [];
        return w.routes['POST /runs/run_1/cancel']();
      },
    };
    const { queryClient } = renderConsole({ hash: '#/runs/run_1', routes });
    queryClient.setQueryData(['approvals', 'pending'], pending);
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    await screen.findByText('The run was cancelled.');
    // A cached pending list, as from an earlier visit, is marked stale by the cancel.
    await waitFor(() => {
      expect(queryClient.getQueryState(['approvals', 'pending'])?.isInvalidated).toBe(true);
    });
    window.location.hash = '#/approvals';
    expect(await screen.findByText('No pending approvals.')).toBeInTheDocument();
  });

  it('REQ-084: the run page with the cancel button has no axe violations', async () => {
    renderConsole({
      hash: '#/runs/run_1',
      routes: world(runOf('wf_slow_fulfillment'), '200').routes,
    });
    await screen.findByRole('button', { name: 'Cancel run' });
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
