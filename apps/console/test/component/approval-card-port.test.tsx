// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval } from '@relay/contract';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

function approval(id: string, created: string): Approval {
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
    created_at: created,
  };
}

const a1 = approval('apr_1', '2026-11-30T11:00:00.000Z');
const a2 = approval('apr_2', '2026-11-30T11:30:00.000Z');

function world(rows: Approval[], opts: { listed?: Approval[]; next?: string } = {}) {
  const routes: Record<string, (call: Recorded) => Response> = {
    'GET /approvals?status=pending&limit=50': () =>
      json(200, { approvals: opts.listed ?? rows, next_cursor: opts.next ?? null }),
  };
  for (const a of rows) {
    routes[`GET /approvals/${a.id}`] = () => json(200, a);
    routes[`POST /approvals/${a.id}/reject`] = () =>
      json(200, { ...a, status: 'rejected', decided_by: 'usr_1', run_status: 'cancelled' });
    routes[`GET /runs/${a.run_id}?steps=summary`] = () =>
      json(200, {
        ...runOf('wf_expense_approval', {
          run_id: a.run_id,
          status: 'waiting_approval',
          input: { amount: 250, requester: 'ana@example.com', receipt: { pages: 2 } },
        }),
        steps: [],
      });
  }
  return routes;
}

const bar = () => screen.getByRole('group', { name: 'Decision' });

async function openCard(id: string, rows: Approval[], opts: Parameters<typeof world>[1] = {}) {
  const view = renderSignedIn({ hash: `#/approve/${id}`, routes: world(rows, opts) });
  await screen.findByRole('heading', { level: 1, name: `Approval ${id}` });
  return view;
}

describe('approval card in the app preview layout (REQ-363, D-2461)', () => {
  it('REQ-363: the card says where it sits among the waiting approvals and names the workflow', async () => {
    await openCard('apr_2', [a1, a2]);
    expect(await screen.findByText('2 of 2 waiting')).toBeInTheDocument();
    expect(await screen.findByText('Expense approval')).toBeInTheDocument();
  });

  it('REQ-363: the count is left out when more pages exist or the approval is not listed', async () => {
    const { unmount } = await openCard('apr_1', [a1, a2], { next: 'c1' });
    expect(await screen.findByText('Expense approval')).toBeInTheDocument();
    expect(screen.queryByText(/of \d+ waiting/)).toBeNull();
    unmount();
    await openCard('apr_2', [a1, a2], { listed: [a1] });
    expect(await screen.findByText('Expense approval')).toBeInTheDocument();
    expect(screen.queryByText(/of \d+ waiting/)).toBeNull();
  });

  it('REQ-363: the key facts add the trigger input’s plain values', async () => {
    await openCard('apr_1', [a1]);
    const facts = screen.getByRole('list', { name: 'Key facts' });
    expect(await within(facts).findByText('ana@example.com')).toBeInTheDocument();
    expect(within(facts).getByText('amount')).toBeInTheDocument();
    expect(facts).not.toHaveTextContent('receipt');
  });

  it('REQ-363: Approve comes first in the thumb bar, then Reject', async () => {
    await openCard('apr_1', [a1]);
    const names = within(bar())
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(names).toEqual(['Approve', 'Reject']);
  });

  it('REQ-363: a suggested reason adds to a typed reason instead of replacing it', async () => {
    const user = userEvent.setup();
    await openCard('apr_1', [a1]);
    await user.click(within(bar()).getByRole('button', { name: 'Reject' }));
    const reason = screen.getByRole('textbox', { name: /Reason/ });
    await user.type(reason, 'Seen this one. ');
    await user.click(screen.getByRole('button', { name: 'Duplicate' }));
    expect(reason).toHaveValue('Seen this one. Duplicate');
  });

  it('REQ-363: a suggestion that would pass the 1,000-character limit leaves the typed reason', async () => {
    const user = userEvent.setup();
    await openCard('apr_1', [a1]);
    await user.click(within(bar()).getByRole('button', { name: 'Reject' }));
    const reason = screen.getByRole('textbox', { name: /Reason/ });
    await user.click(reason);
    await user.paste('x'.repeat(995));
    await user.click(screen.getByRole('button', { name: 'Duplicate' }));
    expect(reason).toHaveValue('x'.repeat(995));
  });

  it('REQ-363: Reject opens a reason sheet whose suggested reasons fill the field', async () => {
    const user = userEvent.setup();
    const { calls } = await openCard('apr_1', [a1]);
    await user.click(within(bar()).getByRole('button', { name: 'Reject' }));
    const sheet = within(bar()).getByRole('group', { name: 'Why are you rejecting it?' });
    const reason = within(sheet).getByRole('textbox', { name: /Reason/ });
    expect(reason).toHaveFocus();
    const picks = within(sheet).getByRole('group', { name: 'Suggested reasons' });
    expect(
      within(picks)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Not within policy', 'Need more information', 'Duplicate']);
    await user.click(within(picks).getByRole('button', { name: 'Need more information' }));
    expect(reason).toHaveValue('Need more information');
    expect(reason).toHaveFocus();
    // In the page flow (D-390), sliding up once through the cut-aware class.
    expect(sheet.className).toMatch(/\bsheet-up\b/);
    expect(sheet.className).not.toMatch(/\b(fixed|sticky|absolute)\b/);
    expect(await axeViolations(document.body)).toEqual([]);
    await user.click(within(sheet).getByRole('button', { name: 'Confirm reject' }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(JSON.parse(post?.body ?? 'null')).toEqual({ comment: 'Need more information' });
  });

  it('REQ-363: the sheet slides up at the base duration and not at all under cut motion', () => {
    const css = readFileSync(join(process.cwd(), 'apps/console/src/styles/global.css'), 'utf8');
    expect(css).toMatch(
      /\.sheet-up \{\s*animation: sheet-up var\(--dur-base\) var\(--ease\) 1 both;\s*@variant motion-cut \{\s*animation: none;/,
    );
  });
});
