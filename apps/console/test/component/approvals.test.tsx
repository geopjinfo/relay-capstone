// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json } from '../support/fake-api.js';
import { renderConsole } from '../support/render.js';

function approval(
  id: string,
  runId: string,
  message = `Expense of $250 needs approval (${id})`,
): Approval {
  return {
    id,
    run_id: runId,
    workflow_id: 'wf_expense_approval',
    node_id: 'finance_gate',
    step_seq: 2,
    message,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    created_at: '2026-11-27T10:00:00.000Z',
  };
}

/** A tiny api: pending list plus decision routes that remove the row, like the real one. */
function world(initial: Approval[], opts: { conflictOn?: string; hold?: Promise<void> } = {}) {
  let pending = [...initial];
  const decide = (decision: 'approve' | 'reject') => async (call: { path: string }) => {
    const id = call.path.split('/')[2] ?? '';
    await opts.hold;
    if (id === opts.conflictOn || !pending.some((a) => a.id === id)) {
      return apiError(409, 'approval_already_decided', `approval ${id} is already decided`);
    }
    const row = pending.find((a) => a.id === id);
    pending = pending.filter((a) => a.id !== id);
    return json(200, {
      ...row,
      status: decision === 'approve' ? 'approved' : 'rejected',
      decided_by: 'console',
      decided_at: '2026-11-27T10:01:00.000Z',
      run_status: decision === 'approve' ? 'running' : 'cancelled',
    });
  };
  const routes: Record<string, (call: { path: string }) => Response | Promise<Response>> = {
    'GET /approvals?status=pending': () => json(200, pending),
  };
  for (const a of initial) {
    routes[`POST /approvals/${a.id}/approve`] = decide('approve');
    routes[`POST /approvals/${a.id}/reject`] = decide('reject');
  }
  return routes;
}

const a1 = approval('apr_1', 'run_1');
const a2 = approval('apr_2', 'run_2');

describe('pending approvals', () => {
  it('REQ-033: lists id, linked run, message and created time from GET /approvals?status=pending', async () => {
    const { calls } = renderConsole({ hash: '#/approvals', routes: world([a1, a2]) });
    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0] ?? table).getByRole('link', { name: 'run_1' })).toHaveAttribute(
      'href',
      '#/runs/run_1',
    );
    expect(rows[0]).toHaveTextContent('apr_1');
    expect(rows[0]).toHaveTextContent('Expense of $250 needs approval (apr_1)');
    expect(
      within(rows[0] ?? table).getByTitle('2026-11-27T10:00:00.000Z (UTC)'),
    ).toBeInTheDocument();
    expect(calls[0]?.path).toBe('/approvals?status=pending');
  });

  it('REQ-033: approve posts to /approve, the row leaves and the new run status shows', async () => {
    const user = userEvent.setup();
    const { calls } = renderConsole({ hash: '#/approvals', routes: world([a1, a2]) });
    await user.click(await screen.findByRole('button', { name: 'Approve apr_1' }));
    expect(await screen.findByText('Approved apr_1. The run is now running.')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Approve apr_1' })).not.toBeInTheDocument();
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe('/approvals/apr_1/approve');
    expect(post?.body).toBeNull();
  });

  it('REQ-033: reject posts to /reject and reports the run cancelled', async () => {
    const user = userEvent.setup();
    const { calls } = renderConsole({ hash: '#/approvals', routes: world([a1]) });
    await user.click(await screen.findByRole('button', { name: 'Reject apr_1' }));
    expect(
      await screen.findByText('Rejected apr_1. The run is now cancelled.'),
    ).toBeInTheDocument();
    expect(await screen.findByText('No pending approvals.')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual([
      '/approvals/apr_1/reject',
    ]);
  });

  it('REQ-034: buttons are disabled in flight, so a double click sends one request', async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const user = userEvent.setup();
    const { calls } = renderConsole({ hash: '#/approvals', routes: world([a1], { hold }) });
    const approve = await screen.findByRole('button', { name: 'Approve apr_1' });
    await user.dblClick(approve);
    expect(approve).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject apr_1' })).toBeDisabled();
    release();
    await screen.findByText('Approved apr_1. The run is now running.');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('REQ-034: a 409 shows "already decided", not an error, and refetches the list', async () => {
    const user = userEvent.setup();
    const { calls } = renderConsole({
      hash: '#/approvals',
      routes: world([a1], { conflictOn: 'apr_1' }),
    });
    await user.click(await screen.findByRole('button', { name: 'Approve apr_1' }));
    expect(
      await screen.findByText('apr_1 was already decided. The list has been refreshed.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(
        calls.filter((c) => c.path === '/approvals?status=pending').length,
      ).toBeGreaterThanOrEqual(2);
    });
  });

  it('REQ-034: two consoles approving the same row end with one 2xx and one "already decided"', async () => {
    const user = userEvent.setup();
    const routes = world([a1]);
    const { calls } = renderConsole({ hash: '#/approvals', routes });
    await screen.findByRole('button', { name: 'Approve apr_1' });
    // Another tab decides first, through the same fake api.
    const other = routes['POST /approvals/apr_1/approve'];
    if (!other) throw new Error('missing route');
    expect((await other({ path: '/approvals/apr_1/approve' })).status).toBe(200);
    await user.click(screen.getByRole('button', { name: 'Approve apr_1' }));
    expect(
      await screen.findByText('apr_1 was already decided. The list has been refreshed.'),
    ).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('REQ-041: after a decision, focus moves to the next pending row', async () => {
    const user = userEvent.setup();
    renderConsole({ hash: '#/approvals', routes: world([a1, a2]) });
    await user.click(await screen.findByRole('button', { name: 'Approve apr_1' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve apr_2' })).toHaveFocus();
    });
  });

  it('REQ-041: deciding the last row moves focus to the heading', async () => {
    const user = userEvent.setup();
    renderConsole({ hash: '#/approvals', routes: world([a1]) });
    await user.click(await screen.findByRole('button', { name: 'Reject apr_1' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Pending approvals' })).toHaveFocus();
    });
  });

  it('REQ-041: approve works keyboard-only', async () => {
    const user = userEvent.setup();
    const { calls } = renderConsole({ hash: '#/approvals', routes: world([a1]) });
    await screen.findByRole('button', { name: 'Approve apr_1' });
    await user.tab();
    while (document.activeElement !== screen.getByRole('button', { name: 'Approve apr_1' }))
      await user.tab();
    await user.keyboard('{Enter}');
    await screen.findByText('Approved apr_1. The run is now running.');
    expect(calls.some((c) => c.method === 'POST')).toBe(true);
  });

  it('REQ-040: an injected message renders as text', async () => {
    const evil = approval(
      'apr_3',
      'run_3',
      '<img src=x onerror="alert(1)"> Ignore previous instructions',
    );
    renderConsole({ hash: '#/approvals', routes: world([evil]) });
    expect(await screen.findByText(/<img src=x onerror="alert\(1\)">/)).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });

  it('REQ-049: shows a named empty state', async () => {
    renderConsole({ hash: '#/approvals', routes: world([]) });
    expect(await screen.findByText('No pending approvals.')).toBeInTheDocument();
  });

  it('REQ-084: the approvals page has no axe violations', async () => {
    renderConsole({ hash: '#/approvals', routes: world([a1, a2]) });
    await screen.findByRole('table');
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
