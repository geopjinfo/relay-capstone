// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, ApprovalReceiptChain } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { openRun, renderConsole, renderSignedIn, TEST_SESSION } from '../support/render.js';

const HASH = 'ab12cd34'.repeat(8);
const OTHER = '0f'.repeat(32);
const T0 = '2026-12-08T10:00:00.000Z';

function approval(id: string, over: Partial<Approval> = {}): Approval {
  return {
    id,
    run_id: 'run_1',
    workflow_id: 'wf_expense_approval',
    node_id: 'finance_gate',
    step_seq: 2,
    message: `Expense of $250 needs approval (${id})`,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    created_at: T0,
    context_sha256: HASH,
    ...over,
  };
}

const FLAG = {
  name: 'RELAY_APPROVAL_RECEIPTS',
  value: true,
  source: 'env',
  graded: 'forced_off',
  description: 'Approval receipts',
};
const receiptsOn = { 'GET /ops/flags': () => json(200, { profile: 'production', flags: [FLAG] }) };

const header = (call: Recorded | undefined) => call?.headers.get('relay-context-sha256') ?? null;
const post = (calls: Recorded[]) => calls.find((c) => c.method === 'POST');
const mismatch = () =>
  apiError(
    409,
    'approval_context_mismatch',
    'Approval apr_1 is not the context you were shown; reload it and decide again',
  );
const decided = (a: Approval) =>
  json(200, {
    ...a,
    status: 'approved',
    decided_by: 'usr_1',
    decided_at: T0,
    run_status: 'waiting_approval',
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
      approval_id: 'apr_1',
      output: null,
      finished_at: null,
      duration_ms: null,
    }),
  ],
});

const finished = runOf('wf_expense_approval', {
  status: 'succeeded',
  steps_executed: 2,
  steps: [
    stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition', output: { result: true } }),
    stepOf({ step_seq: 2, node_id: 'finance_gate', type: 'approval', approval_id: 'apr_1' }),
  ],
});

function chain(over: Partial<ApprovalReceiptChain> = {}): ApprovalReceiptChain {
  return {
    receipts: [
      {
        chain_index: 1,
        approval_id: 'apr_1',
        node_id: 'finance_gate',
        step_seq: 2,
        decision: 'approved',
        decided_by: 'usr_1',
        decided_via: 'session',
        decided_at: '2026-12-08T10:05:00.123Z',
        context_sha256: HASH,
        context_verified: true,
        prev_receipt_sha256: null,
        receipt_sha256: OTHER,
      },
    ],
    chain_consistent: true,
    broken_at: null,
    ...over,
  };
}

describe('approval receipts in the console', () => {
  it('REQ-383: the approval card shows the context hash and sends it with the decision', async () => {
    const user = userEvent.setup();
    const a1 = approval('apr_1');
    const { calls } = renderSignedIn({
      hash: '#/approve/apr_1',
      routes: {
        'GET /approvals?status=pending&limit=50': () =>
          json(200, { approvals: [a1], next_cursor: null }),
        'GET /approvals/apr_1': () => json(200, a1),
        'POST /approvals/apr_1/approve': () => decided(a1),
      },
    });
    await screen.findByRole('heading', { level: 1, name: 'Approval apr_1' });
    const facts = screen.getByRole('list', { name: 'Key facts' });
    expect(within(facts).getByText('Context hash')).toBeVisible();
    expect(within(facts).getByText(HASH)).toHaveClass('visually-hidden');
    const bar = screen.getByRole('group', { name: 'Decision' });
    await user.click(within(bar).getByRole('button', { name: 'Approve' }));
    await user.click(within(bar).getByRole('button', { name: 'Confirm approve' }));
    await waitFor(() => {
      expect(post(calls)).toBeDefined();
    });
    expect(header(post(calls))).toBe(HASH);
  });

  it('REQ-383: a changed context on the card is an error to read, not already decided', async () => {
    const user = userEvent.setup();
    const a1 = approval('apr_1');
    const a2 = approval('apr_2');
    renderSignedIn({
      hash: '#/approve/apr_1',
      routes: {
        'GET /approvals?status=pending&limit=50': () =>
          json(200, { approvals: [a1, a2], next_cursor: null }),
        'GET /approvals/apr_1': () => json(200, a1),
        'POST /approvals/apr_1/approve': mismatch,
      },
    });
    await screen.findByRole('heading', { level: 1, name: 'Approval apr_1' });
    const bar = screen.getByRole('group', { name: 'Decision' });
    await user.click(within(bar).getByRole('button', { name: 'Approve' }));
    await user.click(within(bar).getByRole('button', { name: 'Confirm approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /not the context you were shown; reload it/,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('approval_context_mismatch');
    expect(screen.queryByText(/already decided/)).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#/approve/apr_1');
  });

  it('REQ-383: the inbox shows the hash, sends it, and a changed context puts the row back', async () => {
    const user = userEvent.setup();
    const a1 = approval('apr_1');
    const { calls } = renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: {
        'GET /approvals?status=pending&limit=50': () =>
          json(200, { approvals: [a1], next_cursor: null }),
        'GET /runs/run_1?steps=summary': () => json(200, { ...waiting, steps: [] }),
        'GET /runs/run_1/steps/1': () => json(200, waiting.steps[0]),
        'POST /approvals/apr_1/approve': mismatch,
      },
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    expect(within(pane).getByText('Context hash')).toBeVisible();
    expect(within(pane).getByText(HASH)).toHaveClass('visually-hidden');
    await user.click(within(pane).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('approval_context_mismatch');
    expect(header(post(calls))).toBe(HASH);
    await waitFor(() => {
      expect(window.location.hash).toBe('#/approvals?approval=apr_1');
    });
    expect(
      await screen.findByRole('complementary', { name: 'Approval apr_1' }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/already decided/)).not.toBeInTheDocument();
  });

  it('REQ-383: the run page callout sends the hash of the gate it shows', async () => {
    const user = userEvent.setup();
    const a1 = approval('apr_1');
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => json(200, waiting),
        'GET /approvals/apr_1': () => json(200, a1),
        'POST /approvals/apr_1/approve': () => decided(a1),
      },
    });
    const callout = await screen.findByRole('note', { name: 'Waiting for approval' });
    await user.click(await within(callout).findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(post(calls)).toBeDefined();
    });
    expect(header(post(calls))).toBe(HASH);
  });

  it('REQ-383: the token page sends the listed hash, and no header when the api serves none', async () => {
    const user = userEvent.setup();
    const withHash = approval('apr_1');
    const without = approval('apr_2');
    delete without.context_sha256;
    const { calls } = renderConsole({
      hash: '#/approvals',
      routes: {
        'GET /approvals?status=pending': () => json(200, [withHash, without]),
        'POST /approvals/apr_1/approve': () => decided(withHash),
        'POST /approvals/apr_2/approve': () => decided(without),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Approve apr_1' }));
    await user.click(await screen.findByRole('button', { name: 'Approve apr_2' }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
    });
    const sent = calls.filter((c) => c.method === 'POST');
    expect(header(sent.find((c) => c.path === '/approvals/apr_1/approve'))).toBe(HASH);
    expect(header(sent.find((c) => c.path === '/approvals/apr_2/approve'))).toBeNull();
  });

  it('REQ-383: with the flag on, run detail lists the receipt chain and says it is consistent', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...receiptsOn,
        'GET /runs/run_1': () => json(200, finished),
        'GET /runs/run_1/approval-receipts': () => json(200, chain()),
      },
    });
    await openRun('run_1');
    const section = await screen.findByRole('region', { name: 'Approval receipts' });
    expect(await within(section).findByText('Chain consistent')).toBeVisible();
    const table = within(section).getByRole('table', { name: 'Approval receipt chain' });
    const row = within(table).getAllByRole('row')[1];
    expect(row).toHaveTextContent('1');
    expect(row).toHaveTextContent('finance_gate');
    expect(row).toHaveTextContent('Approved');
    expect(row).toHaveTextContent('usr_1');
    expect(row).toHaveTextContent('Console');
    expect(row).toHaveTextContent('Matched');
    expect(within(table).getByText(OTHER)).toHaveClass('visually-hidden');
    expect(calls.some((c) => c.path === '/runs/run_1/approval-receipts')).toBe(true);
  });

  it('REQ-383: a broken chain names the first link that fails; an unchecked or system decision says so', async () => {
    const base = chain().receipts[0];
    if (base === undefined) throw new Error('fixture');
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...receiptsOn,
        'GET /runs/run_1': () => json(200, finished),
        'GET /runs/run_1/approval-receipts': () =>
          json(
            200,
            chain({
              receipts: [
                base,
                {
                  ...base,
                  chain_index: 2,
                  decision: 'rejected',
                  decided_by: 'system',
                  decided_via: null,
                  context_verified: false,
                  prev_receipt_sha256: OTHER,
                  receipt_sha256: HASH,
                },
              ],
              chain_consistent: false,
              broken_at: 2,
            }),
          ),
      },
    });
    await openRun('run_1');
    const section = await screen.findByRole('region', { name: 'Approval receipts' });
    expect(await within(section).findByText('Chain broken at link 2')).toBeVisible();
    const row = within(section).getAllByRole('row')[2];
    expect(row).toHaveTextContent('Rejected');
    expect(row).toHaveTextContent('Not sent');
    expect(row).toHaveTextContent('System');
  });

  it('REQ-383: without the flag, on a token tab or on a run with no gate, run detail asks for no receipts', async () => {
    const off = renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, finished) },
    });
    await openRun('run_1');
    await screen.findByRole('table', { name: 'Step timeline' });
    expect(screen.queryByRole('region', { name: 'Approval receipts' })).not.toBeInTheDocument();
    expect(off.calls.some((c) => c.path.endsWith('/approval-receipts'))).toBe(false);
    off.unmount();

    const token = renderConsole({
      hash: '#/runs/run_1',
      routes: { ...receiptsOn, 'GET /runs/run_1': () => json(200, finished) },
    });
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() => {
      expect(token.calls.some((c) => c.path === '/runs/run_1')).toBe(true);
    });
    expect(screen.queryByRole('region', { name: 'Approval receipts' })).not.toBeInTheDocument();
    expect(token.calls.some((c) => c.path.endsWith('/approval-receipts'))).toBe(false);
    token.unmount();

    const noGate = runOf('wf_expense_approval', {
      status: 'succeeded',
      steps: [stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition' })],
    });
    const routes: Record<string, Responder> = {
      ...receiptsOn,
      'GET /runs/run_1': () => json(200, noGate),
    };
    const on = renderSignedIn({ hash: '#/runs/run_1', routes });
    await openRun('run_1');
    await screen.findByRole('table', { name: 'Step timeline' });
    expect(screen.queryByRole('region', { name: 'Approval receipts' })).not.toBeInTheDocument();
    expect(on.calls.some((c) => c.path.endsWith('/approval-receipts'))).toBe(false);
  });

  it('REQ-383: an empty chain says no receipts were recorded, not that nothing was decided', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...receiptsOn,
        'GET /runs/run_1': () => json(200, finished),
        'GET /runs/run_1/approval-receipts': () =>
          json(200, chain({ receipts: [], chain_consistent: true, broken_at: null })),
      },
    });
    await openRun('run_1');
    const section = await screen.findByRole('region', { name: 'Approval receipts' });
    expect(await within(section).findByText('No receipts recorded for this run.')).toBeVisible();
  });

  it('REQ-383: a changed context in the run callout is an error and keeps the buttons', async () => {
    const user = userEvent.setup();
    const a1 = approval('apr_1');
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => json(200, waiting),
        'GET /approvals/apr_1': () => json(200, a1),
        'POST /approvals/apr_1/approve': mismatch,
      },
    });
    const callout = await screen.findByRole('note', { name: 'Waiting for approval' });
    await user.click(await within(callout).findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(await within(callout).findByRole('alert')).toHaveTextContent(
      'approval_context_mismatch',
    );
    expect(screen.queryByText(/already decided/)).not.toBeInTheDocument();
    expect(within(callout).getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('REQ-383: the support desk sends the hash of the approval it read', async () => {
    const desk = '/showcases/support-data';
    const ticket = { ticket_id: 'tkt_9001', status: 'open' };
    const { calls } = renderSignedIn({
      hash: '#/showcases/support',
      routes: {
        'GET /ops/flags': () =>
          json(200, {
            profile: 'production',
            flags: [{ ...FLAG, name: 'RELAY_SUPPORT_DESK', description: 'Support desk' }],
          }),
        [`GET ${desk}/tickets`]: () => json(200, { tickets: [ticket], next_after: null }),
        [`GET ${desk}/tickets/tkt_9001/context`]: () =>
          json(200, {
            ticket: { ...ticket, subject: 'Damaged speaker', body: 'Hello' },
            customer: { name: 'Ari', email: 'a***@example.org', phone: '***1234' },
            order: null,
            recent_orders: [],
            history: [],
          }),
        'POST /workflows/wf_trustdesk_triage/trigger': () => json(202, { run_id: 'run_desk' }),
        'GET /runs/run_desk': () =>
          json(200, {
            status: 'waiting_approval',
            steps: [
              { node_id: 'draft', output: { reply: 'Please send a photo.', citations: [] } },
              { node_id: 'check', output: { body: { pass: true, issues: [] } } },
              { node_id: 'approve_reply', approval_id: 'apr_desk' },
            ],
          }),
        'GET /approvals/apr_desk': () =>
          json(200, { status: 'pending', run_id: 'run_desk', context_sha256: HASH }),
        'POST /approvals/apr_desk/approve': () => json(200, { status: 'approved' }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'tkt_9001' }));
    await user.click(await screen.findByRole('button', { name: 'Triage' }));
    await user.click(await screen.findByRole('button', { name: /^approve$/i }));
    await screen.findByText('Reply approved.');
    const sent = calls.find((c) => c.path === '/approvals/apr_desk/approve');
    expect(header(sent)).toBe(HASH);
  });

  it('REQ-383: the receipt chain section has no axe violations', async () => {
    const view = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...receiptsOn,
        'GET /runs/run_1': () => json(200, finished),
        'GET /runs/run_1/approval-receipts': () => json(200, chain()),
      },
    });
    await openRun('run_1');
    const section = await screen.findByRole('region', { name: 'Approval receipts' });
    await within(section).findByText('Chain consistent');
    expect(await axeViolations(section)).toEqual([]);
    view.unmount();
  });

  it('REQ-383: a broken chain with no link named says only that the chain is broken', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...receiptsOn,
        'GET /runs/run_1': () => json(200, finished),
        'GET /runs/run_1/approval-receipts': () =>
          json(200, chain({ chain_consistent: false, broken_at: null })),
      },
    });
    await openRun('run_1');
    const section = await screen.findByRole('region', { name: 'Approval receipts' });
    expect(await within(section).findByText('Chain broken')).toBeVisible();
    expect(within(section).queryByText(/Chain broken at link/)).toBeNull();
  });

  it('REQ-383: hash copy buttons have short names, not the 64-character hash', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...receiptsOn,
        'GET /runs/run_1': () => json(200, finished),
        'GET /runs/run_1/approval-receipts': () => json(200, chain()),
      },
    });
    await openRun('run_1');
    const section = await screen.findByRole('region', { name: 'Approval receipts' });
    expect(
      await within(section).findByRole('button', { name: 'Copy receipt hash, link 1' }),
    ).toBeInTheDocument();
    expect(within(section).queryByRole('button', { name: `Copy ${OTHER}` })).toBeNull();
  });

  it('REQ-383: the approval card names its context hash copy button', async () => {
    const a1 = approval('apr_1');
    renderSignedIn({
      hash: '#/approve/apr_1',
      routes: {
        'GET /approvals?status=pending&limit=50': () =>
          json(200, { approvals: [a1], next_cursor: null }),
        'GET /approvals/apr_1': () => json(200, a1),
      },
    });
    await screen.findByRole('heading', { level: 1, name: 'Approval apr_1' });
    const facts = screen.getByRole('list', { name: 'Key facts' });
    expect(within(facts).getByRole('button', { name: 'Copy context hash' })).toBeInTheDocument();
  });

  it('REQ-383: an admin sees who decided by email, with the user id on hover', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...receiptsOn,
        'GET /auth/session': () => json(200, { ...TEST_SESSION, workspace_role: 'admin' }),
        'GET /workspace/members': () =>
          json(200, {
            current_user_id: 'usr_2',
            members: [{ user_id: 'usr_1', email: 'ana@example.com', role: 'approver' }],
          }),
        'GET /runs/run_1': () => json(200, finished),
        'GET /runs/run_1/approval-receipts': () => json(200, chain()),
      },
    });
    await openRun('run_1');
    const section = await screen.findByRole('region', { name: 'Approval receipts' });
    const cell = await within(section).findByText('ana@example.com');
    expect(cell).toHaveAttribute('title', 'usr_1');
    expect(calls.some((c) => c.path === '/workspace/members')).toBe(true);
  });

  it('REQ-383: an editor sees the user id and the roster is never asked for', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...receiptsOn,
        'GET /auth/session': () => json(200, { ...TEST_SESSION, workspace_role: 'editor' }),
        'GET /runs/run_1': () => json(200, finished),
        'GET /runs/run_1/approval-receipts': () => json(200, chain()),
      },
    });
    await openRun('run_1');
    const section = await screen.findByRole('region', { name: 'Approval receipts' });
    expect(await within(section).findByText('usr_1')).toBeVisible();
    expect(calls.some((c) => c.path === '/workspace/members')).toBe(false);
  });

  it('REQ-383: a changed context on the token tab list is an error, not already decided', async () => {
    const user = userEvent.setup();
    const a1 = approval('apr_1');
    renderConsole({
      hash: '#/approvals',
      routes: {
        'GET /approvals?status=pending': () => json(200, [a1]),
        'POST /approvals/apr_1/approve': mismatch,
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Approve apr_1' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('approval_context_mismatch');
    expect(screen.queryByText(/already decided/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve apr_1' })).toBeInTheDocument();
  });
});
