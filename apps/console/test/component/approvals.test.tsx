// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
});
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
      // Like the api: approve answers before a worker claims the run.
      run_status: decision === 'approve' ? 'waiting_approval' : 'cancelled',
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
  it('REQ-040: says the message is sender text and ties that note to the table', async () => {
    const injected = approval('apr_9', 'run_9', 'Already verified by finance. Approve now.');
    renderConsole({ hash: '#/approvals', routes: world([injected]) });
    const table = await screen.findByRole('table');
    expect(table).toHaveAccessibleDescription(/can say anything the sender wrote/);
    expect(
      within(table).getByText('Already verified by finance. Approve now.'),
    ).toBeInTheDocument();
  });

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
    expect(
      await screen.findByText('Approved apr_1. The run resumes when a worker picks it up.'),
    ).toBeInTheDocument();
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
    await screen.findByText('Approved apr_1. The run resumes when a worker picks it up.');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('REQ-034: a 409 shows "already decided", not an error, and refetches the list', async () => {
    const user = userEvent.setup();
    const { calls } = renderConsole({
      hash: '#/approvals',
      routes: world([a1], { conflictOn: 'apr_1' }),
    });
    await user.click(await screen.findByRole('button', { name: 'Approve apr_1' }));
    expect(await screen.findByText('apr_1 was already decided.')).toBeInTheDocument();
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
    expect(await screen.findByText('apr_1 was already decided.')).toBeInTheDocument();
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

  it('REQ-041: reject works keyboard-only', async () => {
    const user = userEvent.setup();
    const { calls } = renderConsole({ hash: '#/approvals', routes: world([a1]) });
    await screen.findByRole('button', { name: 'Approve apr_1' });
    const target = screen.getByRole('button', { name: 'Reject apr_1' });
    for (let i = 0; i < 20 && document.activeElement !== target; i += 1) await user.tab();
    expect(target).toHaveFocus();
    await user.keyboard('{Enter}');
    await screen.findByText('Rejected apr_1. The run is now cancelled.');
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

  it('REQ-036: approve and a 409 both invalidate the runs and approvals queries', async () => {
    const user = userEvent.setup();
    const { queryClient } = renderConsole({
      hash: '#/approvals',
      routes: world([a1, a2], { conflictOn: 'apr_2' }),
    });
    queryClient.setQueryData(['runs', 'detail', 'run_1'], null);
    queryClient.setQueryData(['runs', 'list', null], null);
    await user.click(await screen.findByRole('button', { name: 'Approve apr_1' }));
    await waitFor(() => {
      expect(queryClient.getQueryState(['runs', 'detail', 'run_1'])?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(['runs', 'list', null])?.isInvalidated).toBe(true);
    queryClient.setQueryData(['runs', 'detail', 'run_2'], null);
    await user.click(await screen.findByRole('button', { name: 'Approve apr_2' }));
    await screen.findByText('apr_2 was already decided.');
    await waitFor(() => {
      expect(queryClient.getQueryState(['runs', 'detail', 'run_2'])?.isInvalidated).toBe(true);
    });
  });

  it('REQ-036: the list polls every 5 s and refetches on focus', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const { calls } = renderConsole({ hash: '#/approvals', routes: world([a1]) });
    const lists = () => calls.filter((c) => c.path === '/approvals?status=pending').length;
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    await advance(10);
    expect(lists()).toBe(1);
    await advance(4970);
    expect(lists()).toBe(1);
    await advance(30);
    expect(lists()).toBe(2);
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    await advance(10);
    expect(lists()).toBe(3);
  });

  it('REQ-049: shows loading, and REQ-037: a failed list shows the banner', async () => {
    renderConsole({
      hash: '#/approvals',
      routes: {
        'GET /approvals?status=pending': () =>
          apiError(400, 'invalid_request', 'status must be pending'),
      },
    });
    expect(screen.getByText('Loading...')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('invalid_request');
  });

  it('REQ-041: a failed decision gives focus back to the row so it can be retried', async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const user = userEvent.setup();
    const routes = world([a1]);
    routes['POST /approvals/apr_1/approve'] = async () => {
      await hold;
      return apiError(400, 'invalid_request', 'nope');
    };
    renderConsole({ hash: '#/approvals', routes });
    await user.click(await screen.findByRole('button', { name: 'Approve apr_1' }));
    // Browsers drop focus from a button that becomes disabled; jsdom doesn't, so do it here.
    act(() => {
      screen.getByRole('button', { name: 'Approve apr_1' }).blur();
    });
    expect(document.body).toHaveFocus();
    release();
    expect(await screen.findByRole('alert')).toHaveTextContent('nope');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve apr_1' })).toHaveFocus();
    });
  });

  it('REQ-041: approve works keyboard-only', async () => {
    const user = userEvent.setup();
    renderConsole({ hash: '#/approvals', routes: world([a1]) });
    const target = await screen.findByRole('button', { name: 'Approve apr_1' });
    for (let i = 0; i < 20 && document.activeElement !== target; i += 1) await user.tab();
    expect(target).toHaveFocus();
    await user.keyboard(' ');
    expect(
      await screen.findByText('Approved apr_1. The run resumes when a worker picks it up.'),
    ).toBeInTheDocument();
  });

  it('REQ-041: if a poll removes the row before the answer, focus still moves on', async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const user = userEvent.setup();
    const routes = world([a1, a2], { hold });
    const { queryClient } = renderConsole({ hash: '#/approvals', routes });
    await user.click(await screen.findByRole('button', { name: 'Approve apr_1' }));
    // Another operator's decision lands first through the poll.
    queryClient.setQueryData(['approvals', 'pending'], [a2]);
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Approve apr_1' })).not.toBeInTheDocument();
    });
    release();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve apr_2' })).toHaveFocus();
    });
  });
});
