// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';
import { savePreference } from '../../src/app/settings.js';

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

const PENDING = '/approvals?status=pending&limit=50';
const posts = (calls: Recorded[]) => calls.filter((c) => c.method === 'POST');

/**
 * An api holding these approvals: each one reads on its own, the pending list shrinks as they
 * are decided, and a decision on one already gone answers 409, as the api's does.
 */
function world(
  initial: Approval[],
  opts: { hold?: Promise<void>; fail?: string; gone?: string } = {},
) {
  let all = [...initial];
  const decide = (decision: 'approve' | 'reject') => async (call: Recorded) => {
    const id = call.path.split('/')[2] ?? '';
    await opts.hold;
    if (id === opts.fail) return apiError(500, 'internal_error', 'Something broke');
    const row = all.find((a) => a.id === id);
    if (row === undefined || row.status !== 'pending' || id === opts.gone) {
      return apiError(409, 'approval_already_decided', 'already decided');
    }
    const decided: Approval = {
      ...row,
      status: decision === 'approve' ? 'approved' : 'rejected',
      decided_by: 'usr_1',
      decided_at: NOW.toISOString(),
    };
    all = all.map((a) => (a.id === id ? decided : a));
    return json(200, {
      ...decided,
      run_status: decision === 'approve' ? 'waiting_approval' : 'cancelled',
    });
  };
  const routes: Record<string, (call: Recorded) => Response | Promise<Response>> = {
    [`GET ${PENDING}`]: () =>
      json(200, { approvals: all.filter((a) => a.status === 'pending'), next_cursor: null }),
  };
  for (const a of initial) {
    routes[`GET /approvals/${a.id}`] = () =>
      json(
        200,
        all.find((x) => x.id === a.id),
      );
    routes[`POST /approvals/${a.id}/approve`] = decide('approve');
    routes[`POST /approvals/${a.id}/reject`] = decide('reject');
    routes[`GET /runs/run_${a.id}?steps=summary`] = () =>
      json(200, {
        ...runOf('wf_expense_approval', { run_id: `run_${a.id}`, status: 'waiting_approval' }),
        steps: [],
      });
  }
  return routes;
}

const a1 = approval('apr_1');
const a2 = approval('apr_2', { created_at: '2026-11-30T11:30:00.000Z' });
const bar = () => screen.getByRole('group', { name: 'Decision' });
/** The console's one polite live region (REQ-253a). */
const live = () => {
  const region = document.querySelector('p[aria-live="polite"][aria-atomic="true"]');
  if (!(region instanceof HTMLElement)) throw new Error('no live region');
  return region;
};

async function openCard(id: string, routes: ReturnType<typeof world>) {
  const view = renderSignedIn({ hash: `#/approve/${id}`, routes });
  await screen.findByRole('heading', { level: 1, name: `Approval ${id}` });
  return view;
}

describe('approval card', () => {
  it('REQ-363: #/approve/{id} opens the approval as a card with the question and key facts', async () => {
    await openCard('apr_1', world([a1]));
    expect(screen.getByRole('heading', { level: 1, name: 'Approval apr_1' })).toHaveFocus();
    expect(screen.getByText('Expense of $250 needs approval (apr_1)')).toBeVisible();
    expect(screen.getByText(/Written by whoever started the run/)).toBeVisible();
    const facts = screen.getByRole('list', { name: 'Key facts' });
    expect(facts).toHaveTextContent('wf_expense_approval');
    expect(facts).toHaveTextContent('finance_gate');
    expect(facts).toHaveTextContent(/1 hr\. ago/);
    expect(await within(facts).findByText('Waiting for approval')).toBeInTheDocument();
    expect(document.title).toBe('Approval apr_1 · Relay');
  });

  it('REQ-363: a token tab gets page not found at the card address', () => {
    renderConsole({ hash: '#/approve/apr_1' });
    expect(screen.getByRole('heading', { level: 1, name: 'Page not found' })).toBeInTheDocument();
  });

  it('REQ-363: the inbox detail pane links to the card', async () => {
    const routes = world([a1]);
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes });
    expect(await screen.findByRole('link', { name: 'Card view' })).toHaveAttribute(
      'href',
      '#/approve/apr_1',
    );
  });

  it('REQ-363: Approve and Reject end a screen-high card at thumb height, never fixed', async () => {
    await openCard('apr_1', world([a1]));
    const group = bar();
    // Pushed to the foot of a card at least the screen's height, in the flow (D-390).
    expect(group.className).toMatch(/\bmt-auto\b/);
    expect(group.className).not.toMatch(/\b(fixed|sticky)\b/);
    expect(group.closest('section')?.className).toMatch(/min-h-\[calc\(100dvh/);
    for (const name of ['Approve', 'Reject']) {
      const button = within(group).getByRole('button', { name });
      expect(button.className).toMatch(/\bmin-h-12\b/);
      expect(button.className).toMatch(/\bflex-1\b/);
    }
  });

  it('REQ-363: a decided approval shows its outcome and no decision buttons', async () => {
    const decided = approval('apr_1', {
      status: 'rejected',
      decided_by: 'usr_1',
      decided_at: '2026-11-30T11:50:00.000Z',
      comment: 'Over budget',
    });
    await openCard('apr_1', world([decided]));
    const facts = screen.getByRole('list', { name: 'Key facts' });
    expect(facts).toHaveTextContent('Rejected');
    expect(screen.getByText('Over budget')).toBeVisible();
    expect(screen.queryByRole('group', { name: 'Decision' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('REQ-363: a closed approval says it closed with its run, undecided', async () => {
    await openCard('apr_1', world([approval('apr_1', { status: 'closed', decided_at: null })]));
    const facts = screen.getByRole('list', { name: 'Key facts' });
    expect(facts).toHaveTextContent(/Closed\s*with its run, undecided/);
    expect(facts).not.toHaveTextContent('not yet');
    expect(screen.queryByRole('group', { name: 'Decision' })).not.toBeInTheDocument();
  });

  it('REQ-363: approving takes two steps, announced, and nothing is sent before the confirm', async () => {
    const user = userEvent.setup();
    const { calls } = await openCard('apr_1', world([a1]));
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    const confirm = within(bar()).getByRole('button', { name: 'Confirm approve' });
    expect(confirm).toHaveFocus();
    expect(live()).toHaveTextContent(/Confirm approving apr_1/);
    expect(posts(calls)).toEqual([]);
    await user.click(within(bar()).getByRole('button', { name: 'Back' }));
    expect(within(bar()).getByRole('button', { name: 'Approve' })).toHaveFocus();
    expect(posts(calls)).toEqual([]);
    // A second swap straight after is announced at once, not held back as a repeat.
    await user.click(within(bar()).getByRole('button', { name: 'Reject' }));
    await user.click(within(bar()).getByRole('button', { name: 'Back' }));
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    expect(live()).toHaveTextContent(/Confirm approving apr_1/);
  });

  it('REQ-363: Back from a reject returns focus to Reject', async () => {
    const user = userEvent.setup();
    await openCard('apr_1', world([a1]));
    await user.click(within(bar()).getByRole('button', { name: 'Reject' }));
    expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveFocus();
    expect(live()).toHaveTextContent(/give a reason/i);
    expect(within(bar()).getByText(/ends as cancelled/)).toBeVisible();
    await user.click(within(bar()).getByRole('button', { name: 'Back' }));
    expect(within(bar()).getByRole('button', { name: 'Reject' })).toHaveFocus();
  });

  it('REQ-363: reject refuses a blank reason, marks the field and sends nothing', async () => {
    const user = userEvent.setup();
    const { calls } = await openCard('apr_1', world([a1]));
    await user.click(within(bar()).getByRole('button', { name: 'Reject' }));
    const reason = screen.getByRole('textbox', { name: /Reason/ });
    await user.type(reason, '   ');
    await user.click(within(bar()).getByRole('button', { name: 'Confirm reject' }));
    expect(reason).toHaveAttribute('aria-invalid', 'true');
    expect(reason).toHaveAccessibleDescription('Give a reason to reject.');
    expect(reason).toHaveFocus();
    expect(reason).toHaveAttribute('maxlength', '1000');
    expect(posts(calls)).toEqual([]);
  });

  it('REQ-363: reject sends the reason as the comment; approve sends no body', async () => {
    const user = userEvent.setup();
    const { calls } = await openCard('apr_1', world([a1, a2]));
    await user.click(within(bar()).getByRole('button', { name: 'Reject' }));
    await user.type(screen.getByRole('textbox', { name: /Reason/ }), '  Over budget ');
    await user.click(within(bar()).getByRole('button', { name: 'Confirm reject' }));
    await screen.findByRole('heading', { level: 1, name: 'Approval apr_2' });
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    await user.click(within(bar()).getByRole('button', { name: 'Confirm approve' }));
    await waitFor(() => {
      expect(posts(calls)).toHaveLength(2);
    });
    const [reject, approve] = posts(calls);
    expect(reject?.path).toBe('/approvals/apr_1/reject');
    expect(JSON.parse(reject?.body ?? 'null')).toEqual({ comment: 'Over budget' });
    expect(approve?.path).toBe('/approvals/apr_2/approve');
    expect(approve?.body ?? null).toBeNull();
  });

  it('REQ-363: the confirm is disabled while the request is out, so it is sent once', async () => {
    const user = userEvent.setup();
    let release = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { calls } = await openCard('apr_1', world([a1], { hold }));
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    const confirm = within(bar()).getByRole('button', { name: /Confirm approve|Sending/ });
    await user.click(confirm);
    expect(within(bar()).getByRole('button', { name: 'Sending...' })).toBeDisabled();
    await user.click(within(bar()).getByRole('button', { name: 'Sending...' }));
    release();
    await screen.findByRole('heading', { name: 'All caught up' });
    expect(posts(calls)).toHaveLength(1);
  });

  it('REQ-363: after a decision the outcome is announced and the oldest pending one opens, focused', async () => {
    const user = userEvent.setup();
    await openCard('apr_1', world([a1, a2]));
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    await user.click(within(bar()).getByRole('button', { name: 'Confirm approve' }));
    const next = await screen.findByRole('heading', { level: 1, name: 'Approval apr_2' });
    await waitFor(() => {
      expect(next).toHaveFocus();
    });
    expect(window.location.hash).toBe('#/approve/apr_2');
    expect(live()).toHaveTextContent('Approved apr_1. The run resumes when a worker picks it up.');
    // The next card's first step is announced at once, not held back behind the last card's.
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    expect(live()).toHaveTextContent(/Confirm approving apr_2/);
  });

  it('REQ-363: with none left it says All caught up, links the inbox and takes focus', async () => {
    const user = userEvent.setup();
    await openCard('apr_1', world([a1]));
    await user.click(within(bar()).getByRole('button', { name: 'Reject' }));
    await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'No receipt');
    await user.click(within(bar()).getByRole('button', { name: 'Confirm reject' }));
    const done = await screen.findByRole('heading', { name: 'All caught up' });
    await waitFor(() => {
      expect(done).toHaveFocus();
    });
    expect(screen.getByRole('link', { name: /approvals inbox/i })).toHaveAttribute(
      'href',
      '#/approvals',
    );
    expect(live()).toHaveTextContent('Rejected apr_1. The run is now cancelled.');
  });

  it('REQ-363: a 409 is announced as already decided and moves on', async () => {
    const user = userEvent.setup();
    await openCard('apr_1', world([a1, a2], { gone: 'apr_1' }));
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    await user.click(within(bar()).getByRole('button', { name: 'Confirm approve' }));
    await screen.findByRole('heading', { level: 1, name: 'Approval apr_2' });
    expect(live()).toHaveTextContent('apr_1 was already decided.');
  });

  it('REQ-363: a failure shows the error, resets the bar and focuses Approve to retry', async () => {
    const user = userEvent.setup();
    await openCard('apr_1', world([a1, a2], { fail: 'apr_1' }));
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    await user.click(within(bar()).getByRole('button', { name: 'Confirm approve' }));
    expect(await screen.findByText('Something broke')).toBeVisible();
    const approve = within(bar()).getByRole('button', { name: 'Approve' });
    await waitFor(() => {
      expect(approve).toHaveFocus();
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Approval apr_1' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/approve/apr_1');
  });

  it('REQ-363: a failed re-read after a failed send keeps the card and its bar', async () => {
    const user = userEvent.setup();
    const routes = world([a1, a2], { fail: 'apr_1' });
    let reads = 0;
    routes['GET /approvals/apr_1'] = () => {
      reads += 1;
      return reads === 1 ? json(200, a1) : apiError(500, 'internal_error', 'Read failed');
    };
    await openCard('apr_1', routes);
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    await user.click(within(bar()).getByRole('button', { name: 'Confirm approve' }));
    expect(await screen.findByText('Something broke')).toBeVisible();
    await waitFor(() => {
      expect(reads).toBeGreaterThan(1);
    });
    expect(within(bar()).getByRole('button', { name: 'Approve' })).toHaveFocus();
  });

  it('REQ-363: an answer that lands after the person left moves nothing', async () => {
    const user = userEvent.setup();
    let release = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await openCard('apr_1', world([a1, a2], { hold }));
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    await user.click(within(bar()).getByRole('button', { name: 'Confirm approve' }));
    await user.click(screen.getByRole('link', { name: 'Inbox' }));
    await screen.findByRole('heading', { level: 1, name: 'Approvals' });
    release();
    await waitFor(() => {
      expect(window.location.hash).toBe('#/approvals');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(window.location.hash).toBe('#/approvals');
  });

  it('REQ-363: the card and its confirm step have no axe violations', async () => {
    const user = userEvent.setup();
    const { container } = await openCard('apr_1', world([a1]));
    await screen.findByText('Waiting for approval');
    expect(await axeViolations(container)).toEqual([]);
    await user.click(within(bar()).getByRole('button', { name: 'Reject' }));
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('approval card in the Simple view (REQ-359)', () => {
  afterEach(() => {
    window.localStorage.clear();
    delete document.documentElement.dataset.view;
  });

  it('REQ-359: the confirm step and the outcome leave the approval id and the worker out', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    await openCard('apr_1', world([a1, a2]));
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    expect(live()).toHaveTextContent(
      'Confirm approving this request. The run carries on past this step in a moment.',
    );
    expect(within(bar()).getByText(/^Confirm approving this request/)).toBeVisible();
    await user.click(within(bar()).getByRole('button', { name: 'Confirm approve' }));
    await screen.findByRole('heading', { level: 1, name: 'Approval apr_2' });
    expect(live()).toHaveTextContent('Approved. The run carries on in a moment.');
  });

  it('REQ-359: the reject step asks for a reason without the approval id', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    await openCard('apr_1', world([a1, a2]));
    await user.click(within(bar()).getByRole('button', { name: 'Reject' }));
    expect(live()).toHaveTextContent(
      'Give a reason, then confirm rejecting. The run stops here and ends as cancelled.',
    );
    expect(live()).not.toHaveTextContent('apr_1');
  });
});
