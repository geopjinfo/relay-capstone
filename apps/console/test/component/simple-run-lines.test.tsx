// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, Run, RunList } from '@relay/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { savePreference } from '../../src/app/settings.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf, stepOf, summaryOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// REQ-359, D-1852: the runs list and the run page's decision line in plain words (#786).

const T0 = '2026-11-27T10:00:00.000Z';

const capped = runOf('wf_runaway', {
  run_id: 'run_cap',
  status: 'failed',
  error: { code: 'max_steps_exceeded', message: 'too many steps' },
  duration_ms: 95_000,
});
const list = (runs: Run[]): RunList => ({ runs: runs.map(summaryOf), next_cursor: null });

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
      approval_id: 'apr_9',
      output: null,
      finished_at: null,
      duration_ms: null,
    }),
  ],
});
const approval: Approval = {
  id: 'apr_9',
  run_id: 'run_1',
  workflow_id: 'wf_expense_approval',
  node_id: 'finance_gate',
  step_seq: 2,
  message: 'Expense of $250 needs approval',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  created_at: T0,
};

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.view;
});

const errorCell = async () => {
  const table = await screen.findByRole('table');
  const row = within(table).getByRole('row', { name: /run_cap/ });
  return within(row).getByRole('cell', { name: /Failed/ });
};

describe('runs list and run page lines in the Simple view (REQ-359)', () => {
  it('REQ-359: the runs list names a failed run’s error in words, not its code', async () => {
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/runs', routes: { 'GET /runs': () => json(200, list([capped])) } });
    const cell = await errorCell();
    expect(cell).toHaveTextContent('The run reached its step cap and stopped.');
    expect(cell).not.toHaveTextContent('max_steps_exceeded');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-359: the Developer view keeps the error code in the runs list', async () => {
    savePreference('view', 'developer');
    renderSignedIn({ hash: '#/runs', routes: { 'GET /runs': () => json(200, list([capped])) } });
    const cell = await errorCell();
    expect(cell).toHaveTextContent('max_steps_exceeded');
    expect(cell).not.toHaveTextContent('step cap');
  });

  it('REQ-359: the Simple view runs list links each run without showing its id or the workflow id', async () => {
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/runs', routes: { 'GET /runs': () => json(200, list([capped])) } });
    const table = await screen.findByRole('table');
    const row = within(table).getByRole('row', { name: /run_cap/ });
    const link = within(row).getByRole('link', { name: /^Open run\s*run_cap$/ });
    expect(link.firstChild).toHaveProperty('textContent', 'Open run');
    expect(link).toHaveAttribute('href', '#/runs/run_cap');
    expect(within(row).getByRole('cell', { name: /runaway/i })).not.toHaveTextContent('wf_runaway');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-359: the Developer view keeps the run id and the workflow id in the runs list', async () => {
    savePreference('view', 'developer');
    renderSignedIn({ hash: '#/runs', routes: { 'GET /runs': () => json(200, list([capped])) } });
    const table = await screen.findByRole('table');
    const row = within(table).getByRole('row', { name: /run_cap/ });
    expect(within(row).getByRole('link', { name: /run_cap/ })).toHaveTextContent('run_cap');
    expect(row).toHaveTextContent('wf_runaway');
  });

  it('REQ-359: an approval made on the run page says the run carries on, without the worker', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    let run: Run = waiting;
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => json(200, run),
        'GET /approvals/apr_9': () => json(200, approval),
        'POST /approvals/apr_9/approve': () => {
          run = { ...waiting, status: 'running' };
          return json(200, {
            ...approval,
            status: 'approved',
            decided_by: 'demo-approver',
            decided_at: T0,
            run_status: 'running',
          });
        },
      },
    });
    const callout = await screen.findByRole('note', { name: 'Waiting for approval' });
    await user.click(await within(callout).findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('alertdialog', { name: /^Approve / });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(screen.queryByRole('note', { name: 'Waiting for approval' })).not.toBeInTheDocument();
    });
    const said = screen.getByText('Approved. The run carries on in a moment.');
    expect(said).toHaveFocus();
    expect(screen.queryByText(/worker picks it up/)).toBeNull();
  });
});
