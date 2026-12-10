// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import type { Approval, PendingApprovalSla } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { dueText, dueTone, policyText, spanText } from '../../src/components/approval-sla.js';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';
import { queryKeys } from '../../src/hooks/query-keys.js';

const MIN = 60_000;

function approval(id: string): Approval {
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
    created_at: new Date(Date.now() - 30 * MIN).toISOString(),
  };
}

function gate(id: string, over: Partial<PendingApprovalSla> = {}): PendingApprovalSla {
  const opened = Date.now() - 30 * MIN;
  return {
    approval_id: id,
    run_id: `run_${id}`,
    workflow_id: 'wf_expense_approval',
    node_id: 'finance_gate',
    opened_at: new Date(opened).toISOString(),
    waiting_seconds: 1800,
    due_at: null,
    overdue: false,
    escalates_at: null,
    expires_at: null,
    escalated_to: [],
    policy: null,
    ...over,
  };
}

const POLICY: NonNullable<PendingApprovalSla['policy']> = {
  version: 3,
  required_approvals: 2,
  approvals: 1,
  approvers: [
    { user_id: 'usr_1', email: 'marta@example.com' },
    { user_id: 'usr_2', email: null },
  ],
  assignee_input_path: 'manager_email',
  remind_every_seconds: 900,
};

function world(opts: { policiesOn: boolean; gates: PendingApprovalSla[] }) {
  const rows = [approval('apr_1'), approval('apr_2')];
  const out: Record<string, (call: Recorded) => Response> = {
    'GET /ops/flags': () =>
      json(200, {
        profile: 'production',
        flags: [
          {
            name: 'RELAY_APPROVAL_POLICIES',
            value: opts.policiesOn,
            source: 'env',
            graded: 'forced_off',
            description: 'approval policies',
          },
        ],
      }),
    'GET /approvals?status=pending&limit=50': () =>
      json(200, { approvals: rows, next_cursor: null }),
    'GET /approvals/sla': () => json(200, { at: new Date().toISOString(), pending: opts.gates }),
    'GET /approvals/stats': () =>
      json(200, {
        days: 30,
        workflows: [
          {
            workflow_id: 'wf_expense_approval',
            decided: 12,
            median_seconds: 372,
            p95_seconds: 4000,
            expired: 0,
            pending: 2,
          },
        ],
      }),
  };
  for (const a of rows) {
    out[`GET /approvals/${a.id}`] = () => json(200, a);
    out[`GET /runs/${a.run_id}?steps=summary`] = () =>
      json(200, {
        ...runOf('wf_expense_approval', { run_id: a.run_id, status: 'waiting_approval' }),
        steps: [],
      });
  }
  return out;
}

const due = (minutes: number) => new Date(Date.now() + minutes * MIN).toISOString();

describe('approval due times and policy line (REQ-247, D-2464)', () => {
  it('REQ-247: a decision refetches the gates (approvals prefix) but not the 30-day medians', () => {
    expect(queryKeys.approvalSla()[0]).toBe('approvals');
    expect(queryKeys.approvalStats()[0]).not.toBe('approvals');
  });

  it('REQ-247: past the escalation time backups can decide, and approvers who left are counted once', () => {
    const now = Date.now();
    const policy = {
      ...POLICY,
      required_approvals: 1,
      assignee_input_path: null,
      approvers: [
        { user_id: 'a', email: 'a@example.com' },
        { user_id: 'b', email: null },
        { user_id: 'c', email: null },
      ],
    };
    const text = policyText(gate('apr_1', { escalates_at: due(-1), policy }), null, now);
    expect(text).toContain('Escalated: backup approvers can decide now.');
    expect(text).toMatch(
      /^One approval from a@example\.com or 2 people no longer in this workspace\./,
    );
  });

  it('REQ-247: spans, due text and tone read like the preview', () => {
    expect(spanText(45)).toBe('45 s');
    expect(spanText(372)).toBe('6 min');
    expect(spanText(3 * 3600 + 58 * 60)).toBe('3 h 58 min');
    expect(spanText(7200)).toBe('2 h');
    expect(spanText(2 * 86400 + 4 * 3600)).toBe('2 d 4 h');
    const now = Date.parse('2026-12-10T12:00:00Z');
    expect(dueText('2026-12-10T12:42:00Z', now)).toBe('due in 42 min');
    expect(dueText('2026-12-10T11:48:00Z', now)).toBe('12 min overdue');
    expect(dueTone('2026-12-10T14:00:00Z', now)).toBe('plain');
    expect(dueTone('2026-12-10T12:20:00Z', now)).toBe('soon');
    expect(dueTone('2026-12-10T11:59:00Z', now)).toBe('over');
  });

  it('REQ-247: the policy line names who decides, how many it takes, deadlines, reminders and the usual wait', () => {
    const text = policyText(
      gate('apr_1', { escalates_at: due(60), expires_at: due(240), policy: POLICY }),
      372,
      Date.now(),
    );
    expect(text).toMatch(
      /^2 approvals needed from marta@example\.com, someone no longer in this workspace or the person named in manager_email, 1 given\./,
    );
    expect(text).toMatch(/Backup approvers join .+\. Expires .+\./);
    expect(text).toMatch(/Reminders every 15 min\./);
    expect(text).toMatch(/usually decided in 6 min\.$/);
    expect(
      policyText(
        gate('apr_1', { escalated_to: ['usr_b'], escalates_at: due(-5), policy: POLICY }),
        null,
        Date.now(),
      ),
    ).toContain('Escalated: backup approvers can decide now.');
    expect(
      policyText(
        gate('apr_1', {
          policy: {
            ...POLICY,
            required_approvals: 1,
            approvals: 0,
            approvers: [],
            assignee_input_path: null,
            remind_every_seconds: null,
          },
        }),
        null,
        Date.now(),
      ),
    ).toBe('One approval from any approver.');
    const many = Array.from({ length: 5 }, (_, i) => ({
      user_id: `u${String(i)}`,
      email: `p${String(i)}@example.com`,
    }));
    expect(
      policyText(
        gate('apr_1', {
          policy: { ...POLICY, required_approvals: 1, approvers: many, assignee_input_path: null },
        }),
        null,
        Date.now(),
      ),
    ).toMatch(/^One approval from p0@example\.com, p1@example\.com, p2@example\.com or 2 more\./);
    expect(policyText(gate('apr_1'), null, Date.now())).toBeNull();
    expect(policyText(null, null, Date.now())).toBeNull();
  });

  it('REQ-247: with policies on, rows show the due chip and the detail shows due and the policy line', async () => {
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: world({
        policiesOn: true,
        gates: [
          gate('apr_1', { due_at: due(20), escalates_at: due(20), policy: POLICY }),
          gate('apr_2', { due_at: due(-12), expires_at: due(-12), overdue: true }),
        ],
      }),
    });
    const list = await screen.findByRole('list', { name: 'Pending approvals, oldest first' });
    const [first, second] = within(list).getAllByRole('link');
    await waitFor(() => {
      expect(first?.querySelector('[data-due]')).toHaveTextContent('due in 20 min');
    });
    expect(first?.querySelector('[data-due]')).toHaveAttribute('data-due', 'soon');
    expect(second?.querySelector('[data-due]')).toHaveTextContent('12 min overdue');
    expect(second?.querySelector('[data-due]')).toHaveAttribute('data-due', 'over');

    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    expect(pane.querySelector('[data-due]')).toHaveTextContent('due in 20 min');
    const line = await waitFor(() => {
      const el = pane.querySelector('[data-policy]');
      expect(el).toHaveTextContent(/usually decided in 6 min/);
      return el;
    });
    expect(line).toHaveTextContent(/2 approvals needed from marta@example\.com/);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-247: with policies off the inbox makes no SLA or stats read and shows the wait as before', async () => {
    const { calls } = renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: world({ policiesOn: false, gates: [gate('apr_1', { due_at: due(20) })] }),
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    expect(pane.querySelector('[data-wait]')).toBeInTheDocument();
    expect(document.querySelector('[data-due]')).toBeNull();
    expect(document.querySelector('[data-policy]')).toBeNull();
    expect(calls.some((c) => c.path.startsWith('/approvals/sla'))).toBe(false);
    expect(calls.some((c) => c.path.startsWith('/approvals/stats'))).toBe(false);
  });

  it('REQ-363: the phone card shows the due chip beside Approval and the policy line under the facts', async () => {
    renderSignedIn({
      hash: '#/approve/apr_1',
      routes: world({
        policiesOn: true,
        gates: [gate('apr_1', { due_at: due(238), expires_at: due(238), policy: POLICY })],
      }),
    });
    await screen.findByRole('heading', { level: 1, name: 'Approval apr_1' });
    await waitFor(() => {
      expect(document.querySelector('[data-due]')).toHaveTextContent('due in 3 h 58 min');
    });
    expect(document.querySelector('[data-due]')).toHaveAttribute('data-due', 'plain');
    await waitFor(() => {
      expect(document.querySelector('[data-policy]')).toHaveTextContent(
        /Expires .+\. Reminders every 15 min\. .*usually decided in 6 min\./,
      );
    });
  });
});
