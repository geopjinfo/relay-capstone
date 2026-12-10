// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const NOW = new Date('2026-11-30T12:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

function approval(id: string, createdAt: string, over: Partial<Approval> = {}): Approval {
  return {
    id,
    run_id: `run_${id}`,
    workflow_id: 'wf_expense_approval',
    node_id: 'finance_gate',
    step_seq: 2,
    message: `Expense needs approval (${id})`,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    created_at: createdAt,
    ...over,
  };
}

const PENDING = '/approvals?status=pending&limit=50';
const oldest = approval('apr_old', '2026-11-30T11:00:00.000Z');
const newer = approval('apr_new', '2026-11-30T11:50:00.000Z');

function routes(rows: Approval[], next: string | null = null) {
  return {
    [`GET ${PENDING}`]: () => json(200, { approvals: rows, next_cursor: next }),
    'GET /runs/run_apr_old?steps=summary': () =>
      json(200, { ...runOf('wf_expense_approval', { run_id: 'run_apr_old' }), steps: [] }),
  };
}

const prompt = () => {
  const el = document.querySelector<HTMLElement>('[data-approval-prompt]');
  if (el === null) throw new Error('no prompt');
  return el;
};

describe('approvals pick prompt', () => {
  it('REQ-302: with nothing open, Pending offers the oldest approval and how long it has waited', async () => {
    renderSignedIn({ hash: '#/approvals', routes: routes([oldest, newer]) });
    await pageHeading('Approvals');
    await screen.findByRole('list', { name: /^Pending/ });
    const pane = prompt();
    expect(pane).toHaveTextContent('Pick an approval to see its message and context.');
    expect(pane).toHaveTextContent('2 waiting. The oldest came in 1 hr. ago');
    const open = within(pane).getByRole('link', { name: 'Open the oldest' });
    expect(open).toHaveAttribute('href', '#/approvals?approval=apr_old');
    // Arriving doesn't open anything: focus stays where the route put it.
    expect(screen.queryByRole('complementary', { name: /^Approval / })).not.toBeInTheDocument();
  });

  it('REQ-302: the count says more wait past the first page', async () => {
    renderSignedIn({ hash: '#/approvals', routes: routes([oldest, newer], 'cur_2') });
    await screen.findByRole('list', { name: /^Pending/ });
    expect(prompt()).toHaveTextContent('2+ waiting.');
  });

  it('REQ-302: Open the oldest opens it in the detail pane', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/approvals', routes: routes([oldest, newer]) });
    await screen.findByRole('list', { name: /^Pending/ });
    await user.click(within(prompt()).getByRole('link', { name: 'Open the oldest' }));
    expect(await screen.findByRole('complementary', { name: 'Approval apr_old' })).toBeVisible();
    expect(document.querySelector('[data-approval-prompt]')).toBeNull();
  });
});
