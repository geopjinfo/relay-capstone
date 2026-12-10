// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import type { Approval } from '@relay/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { savePreference } from '../../src/app/settings.js';
import { nextStepText } from '../../src/components/approval-detail.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf, workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const gate: Approval = {
  id: 'apr_1',
  run_id: 'run_apr_1',
  workflow_id: 'wf_expense_approval',
  node_id: 'finance_gate',
  step_seq: 2,
  message: 'Expense of $250 needs approval',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  created_at: '2026-11-30T11:00:00.000Z',
};

function routes(approval: Approval) {
  return {
    'GET /approvals?status=pending&limit=50': () =>
      json(200, { approvals: [approval], next_cursor: null }),
    'GET /runs/run_apr_1?steps=summary': () =>
      json(200, {
        ...runOf('wf_expense_approval', { run_id: 'run_apr_1', status: 'waiting_approval' }),
        steps: [],
      }),
    'GET /runs/run_apr_1/steps/1': () => json(404, { error: { code: 'not_found' } }),
  };
}

afterEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.view;
});

describe('approval next step (REQ-247)', () => {
  it('REQ-247: a pending approval says in one line which step approving runs, and both buttons carry it', async () => {
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: routes(gate) });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    const line = await within(pane).findByText(
      'Approve and the run goes on to approved_notice (notify) as step 3. Reject and the run ends as cancelled.',
    );
    expect(line.tagName).toBe('P');
    for (const name of ['Approve', 'Reject']) {
      expect(within(pane).getByRole('button', { name })).toHaveAccessibleDescription(
        line.textContent,
      );
    }
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-247: the Simple view names the step without its type or number', async () => {
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: routes(gate) });
    const pane = await screen.findByRole('complementary', { name: 'Approval' });
    expect(
      await within(pane).findByText(
        'Approve and the run goes on to the step approved_notice. Reject and the run ends as cancelled.',
      ),
    ).toBeVisible();
  });

  it('REQ-247: a decided approval has no next-step line', async () => {
    const decided: Approval = {
      ...gate,
      status: 'approved',
      decided_by: 'usr_1',
      decided_at: '2026-11-30T11:30:00.000Z',
    };
    renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: routes(decided) });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    await within(pane).findByText('Run is');
    expect(within(pane).queryByText(/^Approve and the run/)).toBeNull();
  });

  it('REQ-247: the line reads the definition: last step, unknown gate, missing next node', () => {
    const definition = workflowFor('wf_expense_approval').definition;
    const last = {
      ...definition,
      nodes: definition.nodes.map((n) => (n.id === 'finance_gate' ? { ...n, next: null } : n)),
    };
    expect(nextStepText(last, gate, false)).toBe(
      'Approve and the run finishes here. Reject and the run ends as cancelled.',
    );
    expect(nextStepText(definition, { node_id: 'nope', step_seq: 1 }, false)).toBeNull();
    const dangling = {
      ...definition,
      nodes: definition.nodes.filter((n) => n.id !== 'approved_notice'),
    };
    expect(nextStepText(dangling, gate, false)).toBe(
      'Approve and the run goes on to the step approved_notice. Reject and the run ends as cancelled.',
    );
  });
});
