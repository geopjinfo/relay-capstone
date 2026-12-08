// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, ApprovalPage } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savePreference } from '../../src/app/settings.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { pageHeading, renderConsole, renderSignedIn } from '../support/render.js';

const NOW = new Date('2026-11-30T12:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

function approval(id: string, over: Partial<Approval> = {}): Approval {
  return {
    id,
    run_id: `run_${id}`,
    workflow_id: 'wf_expense_approval',
    node_id: 'finance_gate',
    step_seq: 2,
    message: `Expense of $250 needs approval (${id})`,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    created_at: '2026-11-30T11:00:00.000Z',
    ...over,
  };
}

const page = (approvals: Approval[], next: string | null = null): ApprovalPage => ({
  approvals,
  next_cursor: next,
});

const PENDING = '/approvals?status=pending&limit=50';
const paths = (calls: Recorded[]) => calls.map((c) => c.path);
const approvalCalls = (calls: Recorded[]) =>
  calls.filter((c) => c.path.startsWith('/approvals')).map((c) => `${c.method} ${c.path}`);

/** The run and the step before its gate, for the context pane. */
function contextRoutes(id: string) {
  return {
    [`GET /runs/run_${id}?steps=summary`]: () =>
      json(200, {
        ...runOf('wf_expense_approval', {
          run_id: `run_${id}`,
          status: 'waiting_approval',
          input: { amount: 250, requester: `${id}@example.com` },
        }),
        steps: [],
      }),
    [`GET /runs/run_${id}/steps/1`]: () =>
      json(
        200,
        stepOf({
          step_seq: 1,
          node_id: 'classify',
          type: 'ai_classify',
          output: { category: 'travel' },
        }),
      ),
  };
}

/** A pending list the decision routes shrink, as the api's does. */
function inbox(initial: Approval[], opts: { hold?: Promise<void>; fail?: string } = {}) {
  let pending = [...initial];
  const decide = (decision: 'approve' | 'reject') => async (call: Recorded) => {
    const id = call.path.split('/')[2] ?? '';
    await opts.hold;
    if (id === opts.fail) return apiError(500, 'internal_error', 'Something broke');
    const row = pending.find((a) => a.id === id);
    if (row === undefined) return apiError(409, 'approval_already_decided', 'already decided');
    pending = pending.filter((a) => a.id !== id);
    return json(200, {
      ...row,
      status: decision === 'approve' ? 'approved' : 'rejected',
      decided_by: 'usr_1',
      decided_at: '2026-11-30T12:00:00.000Z',
      run_status: decision === 'approve' ? 'waiting_approval' : 'cancelled',
    });
  };
  const routes: Record<string, (call: Recorded) => Response | Promise<Response>> = {
    [`GET ${PENDING}`]: () => json(200, page(pending)),
  };
  for (const a of initial) {
    routes[`POST /approvals/${a.id}/approve`] = decide('approve');
    routes[`POST /approvals/${a.id}/reject`] = decide('reject');
    Object.assign(routes, contextRoutes(a.id));
  }
  return routes;
}

const a1 = approval('apr_1');
const a2 = approval('apr_2', { created_at: '2026-11-30T11:30:00.000Z' });
const list = () => screen.getByRole('list', { name: 'Pending approvals, oldest first' });

describe('approvals inbox', () => {
  it('REQ-247: a token tab keeps v1’s table and its single call', async () => {
    const { calls } = renderConsole({
      hash: '#/approvals',
      routes: { 'GET /approvals?status=pending': () => json(200, [a1]) },
    });
    expect(await screen.findByRole('heading', { name: 'Pending approvals' })).toBeInTheDocument();
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Approval lists' })).not.toBeInTheDocument();
    expect(approvalCalls(calls)).toEqual(['GET /approvals?status=pending']);
  });

  it('REQ-247: a signed-in session gets the pending list, oldest first, from the paged call', async () => {
    const { calls } = renderSignedIn({ hash: '#/approvals', routes: inbox([a1, a2]) });
    const rows = within(await screen.findByRole('list', { name: /^Pending/ })).getAllByRole('link');
    expect(rows.map((r) => r.getAttribute('data-approval-link'))).toEqual(['apr_1', 'apr_2']);
    expect(rows[0]).toHaveTextContent('Expense of $250 needs approval (apr_1)');
    expect(rows[0]).toHaveTextContent('finance_gate');
    expect(rows[0]).toHaveAttribute('href', '#/approvals?approval=apr_1');
    const tabs = screen.getByRole('navigation', { name: 'Approval lists' });
    expect(within(tabs).getByRole('link', { name: 'Pending' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByText('Pick an approval to see its message and context.')).toBeVisible();
    expect(approvalCalls(calls)).toEqual([`GET ${PENDING}`]);
  });

  it('REQ-247: opening an approval shows its message, facts and context, and moves focus to it', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({ hash: '#/approvals', routes: inbox([a1, a2]) });
    await user.click(await screen.findByRole('link', { name: /apr_1\)/ }));
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    expect(window.location.hash).toBe('#/approvals?approval=apr_1');
    expect(within(pane).getByRole('heading', { name: 'Approval apr_1' })).toHaveFocus();
    expect(list().querySelector('[aria-current="true"]')).toHaveAttribute(
      'data-approval-link',
      'apr_1',
    );
    expect(
      within(pane).getByText('Expense of $250 needs approval (apr_1)'),
    ).toHaveAccessibleDescription(/can say anything the sender wrote/);
    expect(within(pane).getByRole('link', { name: 'wf_expense_approval' })).toHaveAttribute(
      'href',
      '#/workflows/wf_expense_approval',
    );
    expect(within(pane).getByText('finance_gate, step 2')).toBeInTheDocument();
    expect(await within(pane).findByRole('group', { name: 'Trigger input' })).toHaveTextContent(
      '"amount": 250',
    );
    expect(
      await within(pane).findByRole('group', { name: 'Output of step 1, classify' }),
    ).toHaveTextContent('"category": "travel"');
    expect(paths(calls)).toEqual(
      expect.arrayContaining(['/runs/run_apr_1?steps=summary', '/runs/run_apr_1/steps/1']),
    );
    // Opening another row reads no list again.
    expect(paths(calls).filter((p) => p === PENDING)).toHaveLength(1);
  });

  it('REQ-247: approve asks first, sends the comment, drops the row at once and opens the next one', async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: inbox([a1, a2], { hold }),
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    await user.click(within(pane).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
    expect(dialog).toHaveAccessibleDescription(/continues past this gate/);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Comment (optional)' }),
      '  Receipt checked  ',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    // Gone from the list before the api has answered, with the next one open and focused.
    await waitFor(() => {
      expect(list().querySelector('[data-approval-link="apr_1"]')).toBeNull();
    });
    expect(window.location.hash).toBe('#/approvals?approval=apr_2');
    expect(await screen.findByRole('heading', { name: 'Approval apr_2' })).toHaveFocus();
    release();
    // Announced in the page's live region, as v1 does.
    expect(
      await screen.findByText('Approved apr_1. The run resumes when a worker picks it up.'),
    ).toHaveAttribute('role', 'status');
    // No read of the decided approval on its own: the page had already moved on from it.
    await waitFor(() => {
      expect(approvalCalls(calls)).toEqual([
        `GET ${PENDING}`,
        'POST /approvals/apr_1/approve',
        `GET ${PENDING}`,
      ]);
    });
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => c.path)).toEqual(['/approvals/apr_1/approve']);
    expect(posts[0]?.body).toBe(JSON.stringify({ comment: 'Receipt checked' }));
  });

  it('REQ-247: reject is destructive; cancel sends nothing, and a reject without a comment has no body', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: inbox([a1]),
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    await user.click(within(pane).getByRole('button', { name: 'Reject' }));
    let dialog = await screen.findByRole('alertdialog', { name: 'Reject apr_1?' });
    expect(dialog).toHaveAccessibleDescription(/ends as cancelled/);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);

    await user.click(within(pane).getByRole('button', { name: 'Reject' }));
    dialog = await screen.findByRole('alertdialog', { name: 'Reject apr_1?' });
    const confirm = within(dialog).getByRole('button', { name: 'Reject' });
    expect(confirm.className).toMatch(/bg-danger-solid/);
    await user.click(confirm);
    expect(
      await screen.findByText('Rejected apr_1. The run is now cancelled.'),
    ).toBeInTheDocument();
    // The last one decided: the empty state shows and focus goes to the page heading.
    expect(await screen.findByRole('region', { name: 'No pending approvals' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Approvals', level: 1 })).toHaveFocus();
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe('/approvals/apr_1/reject');
    expect(post?.body).toBeNull();
  });

  it('REQ-247: a failed decision puts the row back, reopens it and shows the error', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: inbox([a1, a2], { fail: 'apr_1' }),
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    await user.click(within(pane).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Something broke');
    await waitFor(() => {
      expect(window.location.hash).toBe('#/approvals?approval=apr_1');
    });
    expect(list().querySelector('[data-approval-link="apr_1"]')).not.toBeNull();
    expect(
      await screen.findByRole('complementary', { name: 'Approval apr_1' }),
    ).toBeInTheDocument();
  });

  it('REQ-247: the decided tab lists every decision but pending ones, with a facet in the URL', async () => {
    const user = userEvent.setup();
    const approved = approval('apr_3', {
      status: 'approved',
      decided_by: 'usr_2',
      decided_at: '2026-11-30T11:45:00.000Z',
      decided_via: 'session',
      decided_role: 'approver',
      comment: 'Within budget',
    });
    const rejected = approval('apr_4', {
      status: 'rejected',
      decided_by: 'key_1',
      decided_at: '2026-11-30T11:50:00.000Z',
      decided_via: 'api_key',
    });
    const { calls } = renderSignedIn({
      hash: '#/approvals?tab=decided',
      routes: {
        'GET /approvals?limit=50': () => json(200, page([rejected, a1, approved])),
        'GET /approvals?status=rejected&limit=50': () => json(200, page([rejected])),
        ...contextRoutes('apr_3'),
      },
    });
    const decided = await screen.findByRole('list', { name: 'Decided approvals, newest first' });
    expect(
      within(decided)
        .getAllByRole('link')
        .map((r) => r.getAttribute('data-approval-link')),
    ).toEqual(['apr_4', 'apr_3']);
    await user.click(within(decided).getByRole('link', { name: /apr_3\)/ }));
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_3' });
    expect(within(pane).getByText('usr_2 (session, approver)')).toBeInTheDocument();
    expect(within(pane).getByText('Within budget')).toBeInTheDocument();
    expect(within(pane).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'rejected' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/approvals?tab=decided&decision=rejected');
    });
    expect(approvalCalls(calls)).toEqual([
      'GET /approvals?limit=50',
      'GET /approvals?status=rejected&limit=50',
    ]);
  });

  it('REQ-247: a link to an approval the list doesn’t hold reads that approval', async () => {
    const closed = approval('apr_8', { status: 'closed', decided_at: '2026-11-30T11:00:00.000Z' });
    const { calls } = renderSignedIn({
      hash: '#/approvals?approval=apr_8',
      routes: {
        ...inbox([a1]),
        'GET /approvals/apr_8': () => json(200, closed),
        ...contextRoutes('apr_8'),
      },
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_8' });
    expect(within(pane).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(approvalCalls(calls)).toEqual([`GET ${PENDING}`, 'GET /approvals/apr_8']);
  });

  it('REQ-247: load more follows the cursor', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/approvals',
      routes: {
        [`GET ${PENDING}`]: () => json(200, page([a1], 'c1')),
        [`GET /approvals?status=pending&limit=50&cursor=c1`]: () => json(200, page([a2])),
      },
    });
    await pageHeading(/approvals/i);
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    await waitFor(() => {
      expect(within(list()).getAllByRole('link')).toHaveLength(2);
    });
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('REQ-247: a poll that lands before the answer does not bring the row back', async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: inbox([a1, a2], { hold }),
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    await user.click(within(pane).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    // The api still lists apr_1 as pending while the decision is held.
    await queryClient.refetchQueries({ queryKey: ['approvals', 'inbox', 'pending'] });
    expect(list().querySelector('[data-approval-link="apr_1"]')).toBeNull();
    release();
    await screen.findByText('Approved apr_1. The run resumes when a worker picks it up.');
    expect(list().querySelector('[data-approval-link="apr_1"]')).toBeNull();
  });

  it('REQ-247: someone else deciding first reads as already decided, and the row stays out', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: {
        ...inbox([a1, a2]),
        'POST /approvals/apr_1/approve': () =>
          apiError(409, 'approval_already_decided', 'already decided'),
      },
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    await user.click(within(pane).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('apr_1 was already decided.')).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(list().querySelector('[data-approval-link="apr_1"]')).toBeNull();
    expect(window.location.hash).toBe('#/approvals?approval=apr_2');
  });

  it('REQ-247: cancelling a confirm puts focus back on the button that opened it', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: inbox([a1]) });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    const reject = within(pane).getByRole('button', { name: 'Reject' });
    await user.click(reject);
    await screen.findByRole('alertdialog', { name: 'Reject apr_1?' });
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(reject).toHaveFocus();
    });
  });

  it('REQ-247: an answer that lands after a tab switch is still announced and moves nothing', async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: {
        ...inbox([a1, a2], { hold, fail: 'apr_1' }),
        'GET /approvals?limit=50': () => json(200, page([])),
      },
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    await user.click(within(pane).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await user.click(screen.getByRole('link', { name: 'Decided' }));
    await screen.findByRole('region', { name: 'No decided approvals' });
    release();
    expect(await screen.findByRole('alert')).toHaveTextContent('Something broke');
    expect(window.location.hash).toBe('#/approvals?tab=decided');
  });

  it('REQ-366: an empty inbox teaches what an approval is, on both tabs, with one action each', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/approvals',
      routes: {
        [`GET ${PENDING}`]: () => json(200, page([])),
        'GET /approvals?limit=50': () => json(200, page([])),
      },
    });
    const concept = 'A step that waits for a person to approve or reject before the run goes on.';
    const pending = await screen.findByRole('region', { name: 'No pending approvals' });
    expect(pending).toHaveTextContent(concept);
    expect(within(pending).getAllByRole('link')).toHaveLength(2);
    expect(within(pending).getByRole('link', { name: 'Go to runs' })).toHaveAttribute(
      'href',
      '#/runs',
    );
    expect(
      within(pending)
        .getByRole('link', { name: /How approvals work/ })
        .getAttribute('href'),
    ).toMatch(/README\.md#run-state-machine$/);
    expect(await axeViolations(pending)).toEqual([]);

    await user.click(screen.getByRole('link', { name: 'Decided' }));
    const decided = await screen.findByRole('region', { name: 'No decided approvals' });
    expect(decided).toHaveTextContent(concept);
    await user.click(within(decided).getByRole('link', { name: 'See pending approvals' }));
    expect(await screen.findByRole('region', { name: 'No pending approvals' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/approvals');
  });

  it('REQ-366: a decision facet with no match says so and clears the facet, not the teaching state', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/approvals?tab=decided&decision=rejected',
      routes: {
        'GET /approvals?status=rejected&limit=50': () => json(200, page([])),
        'GET /approvals?limit=50': () => json(200, page([])),
      },
    });
    const empty = await screen.findByRole('region', { name: 'No matching approvals' });
    expect(empty).toHaveTextContent('No decided approval is rejected.');
    expect(screen.queryByRole('region', { name: 'No decided approvals' })).toBeNull();
    await user.click(within(empty).getByRole('button', { name: 'Show every decision' }));
    expect(await screen.findByRole('region', { name: 'No decided approvals' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/approvals?tab=decided');
  });

  it('REQ-247: a decided page made only of pending rows says to load more', async () => {
    renderSignedIn({
      hash: '#/approvals?tab=decided',
      routes: { 'GET /approvals?limit=50': () => json(200, page([a1, a2], 'c1')) },
    });
    expect(
      await screen.findByText('Nothing to show on this page yet. Load more to keep looking.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument();
  });

  it('REQ-247: the inbox and its confirm have no axe violations', async () => {
    const user = userEvent.setup();
    const { container } = renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: inbox([a1, a2]),
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    await within(pane).findByRole('group', { name: 'Trigger input' });
    expect(await axeViolations(container)).toEqual([]);
    await user.click(within(pane).getByRole('button', { name: 'Reject' }));
    // The dialog itself; Base UI hides the page behind it with aria-hidden while it traps focus,
    // which axe flags in jsdom because nothing here supports inert.
    expect(await axeViolations(await screen.findByRole('alertdialog'))).toEqual([]);
  });
});

describe('approval confirm in the Simple view (REQ-359)', () => {
  afterEach(() => {
    window.localStorage.clear();
    delete document.documentElement.dataset.view;
  });

  it('REQ-359: the confirm names the request, not its ids, and the status line says when', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: inbox([a1, a2]) });
    const pane = await screen.findByRole('complementary', { name: 'Approval' });
    await user.click(within(pane).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve this request?' });
    expect(dialog).toHaveAccessibleDescription(
      /Expense of \$250 needs approval \(apr_1\).*carries on past this step in a moment/,
    );
    expect(dialog).not.toHaveTextContent(/run_apr_1|finance_gate|worker/);
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    const said = await screen.findByText('Approved. The run carries on in a moment.');
    expect(said).toHaveAttribute('role', 'status');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-359: a request someone else decided says so without its id', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: {
        ...inbox([a1, a2]),
        'POST /approvals/apr_1/reject': () =>
          apiError(409, 'approval_already_decided', 'already decided'),
      },
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval' });
    await user.click(within(pane).getByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Reject this request?' });
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(await screen.findByText('Someone already decided this request.')).toHaveAttribute(
      'role',
      'status',
    );
  });

  it('REQ-359: a rejection says the run status, without the approval id', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: inbox([a1, a2]) });
    const pane = await screen.findByRole('complementary', { name: 'Approval' });
    await user.click(within(pane).getByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Reject this request?' });
    expect(dialog).toHaveAccessibleDescription(/stops here and ends as cancelled/);
    expect(dialog).not.toHaveTextContent(/run_apr_1|finance_gate/);
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(await screen.findByText('Rejected. Run status: Cancelled.')).toHaveAttribute(
      'role',
      'status',
    );
  });

  it('REQ-359: an approval the worker already took says the run’s plain status', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: {
        ...inbox([a1, a2]),
        'POST /approvals/apr_1/approve': () =>
          json(200, {
            ...a1,
            status: 'approved',
            decided_by: 'usr_1',
            decided_at: '2026-11-30T12:00:00.000Z',
            run_status: 'succeeded',
          }),
      },
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval' });
    await user.click(within(pane).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve this request?' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Approved. Run status: Succeeded.')).toHaveAttribute(
      'role',
      'status',
    );
  });

  it('REQ-359: the Developer view keeps the ids in the confirm', async () => {
    const user = userEvent.setup();
    savePreference('view', 'developer');
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: inbox([a1, a2]) });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    await user.click(within(pane).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
    expect(dialog).toHaveAccessibleDescription(/Run run_apr_1, gate finance_gate/);
  });
});
