// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import type { Approval, RunList } from '@relay/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { savePreference } from '../../src/app/settings.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf, stepOf, summaryOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// REQ-359: the overview's failed run line and the approval pane in plain words (#786).

const WF = 'wf_expense_approval';
const capped = summaryOf(
  runOf(WF, {
    run_id: 'run_cap',
    status: 'failed',
    error: { code: 'max_steps_exceeded', message: 'Run exceeded limits.max_steps (12)' },
  }),
);
const runs = (list: RunList['runs']): RunList => ({ runs: list, next_cursor: null });

function overview() {
  return renderSignedIn({
    hash: '',
    routes: {
      'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }),
      'GET /runs': () => json(200, runs([capped])),
    },
  });
}

const gate: Approval = {
  id: 'apr_1',
  run_id: 'run_apr_1',
  workflow_id: WF,
  node_id: 'finance_gate',
  step_seq: 2,
  message: 'Expense of $250 needs approval',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  created_at: '2026-11-30T11:00:00.000Z',
};

function approvalPane() {
  return renderSignedIn({
    hash: '#/approvals?approval=apr_1',
    routes: {
      'GET /approvals?status=pending&limit=50': () =>
        json(200, { approvals: [gate], next_cursor: null }),
      'GET /runs/run_apr_1?steps=summary': () =>
        json(200, { ...runOf(WF, { run_id: 'run_apr_1', status: 'waiting_approval' }), steps: [] }),
      'GET /runs/run_apr_1/steps/1': () =>
        json(
          200,
          stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition', output: { result: true } }),
        ),
    },
  });
}

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.view;
});

describe('Simple view wording on the overview and the approval pane (REQ-359)', () => {
  it('REQ-359: the overview names a failed run’s error in words, not the engine’s limits.max_steps message', async () => {
    savePreference('view', 'simple');
    overview();
    const row = await screen.findByText('The run reached its step cap and stopped.', {
      exact: false,
    });
    expect(row).not.toHaveTextContent('limits.max_steps');
    expect(document.body).not.toHaveTextContent('limits.max_steps');
  });

  it('REQ-359: the Developer view overview keeps the engine’s error message', async () => {
    savePreference('view', 'developer');
    overview();
    expect(
      await screen.findByText('Run exceeded limits.max_steps (12)', { exact: false }),
    ).toBeInTheDocument();
  });

  it('REQ-359: the approval pane labels the run’s status and a condition’s answer in words', async () => {
    savePreference('view', 'simple');
    approvalPane();
    const pane = await screen.findByRole('complementary', { name: 'Approval' });
    await within(pane).findByText('Run is');
    expect(within(pane).getByText('Waiting for approval')).toBeVisible();
    expect(within(pane).queryByText('waiting_approval')).toBeNull();
    const output = await within(pane).findByRole('group', { name: /^Output of step 1/ });
    expect(within(output).getByText('Condition met')).toBeVisible();
    expect(within(output).queryByText('Result')).toBeNull();
    expect(within(output).getByText('Yes')).toBeVisible();
    expect(await axeViolations(pane)).toEqual([]);
  });
});
