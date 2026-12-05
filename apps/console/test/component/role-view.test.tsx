// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, WorkspaceRole } from '@relay/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { setDefaultView } from '../../src/app/settings.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { renderConsole, renderSignedIn, TEST_SESSION } from '../support/render.js';

const html = document.documentElement;

afterEach(() => {
  window.localStorage.clear();
  // The role default is module state; put it back so each test starts from the brand default.
  act(() => {
    setDefaultView('developer');
  });
  delete html.dataset.view;
});

const sessionAs = (role: WorkspaceRole | undefined) => ({
  'GET /auth/session': () =>
    json(200, role === undefined ? TEST_SESSION : { ...TEST_SESSION, workspace_role: role }),
});

const run = runOf('wf_expense_approval', { status: 'waiting_approval' });
const runRoute = { 'GET /runs/run_1': () => json(200, run) };

describe('role default view (REQ-359)', () => {
  it.each<[WorkspaceRole, 'simple' | 'developer']>([
    ['viewer', 'simple'],
    ['approver', 'simple'],
    ['editor', 'developer'],
    ['admin', 'developer'],
    ['owner', 'developer'],
  ])('REQ-359: with nothing saved, a %s starts in the %s view', async (role, view) => {
    renderSignedIn({ hash: '#/runs/run_1', routes: { ...sessionAs(role), ...runRoute } });
    await screen.findByRole('heading', {
      level: 1,
      name: view === 'simple' ? 'Run' : /^Run run_1/,
    });
    expect(html).toHaveAttribute('data-view', view);
    // A default is not a choice: nothing is saved, so a later role change still moves it.
    expect(window.localStorage.getItem('relay.appearance.view')).toBeNull();
  });

  it('REQ-359: a session without a role starts in the Developer view', async () => {
    renderSignedIn({ hash: '#/runs/run_1', routes: { ...sessionAs(undefined), ...runRoute } });
    await screen.findByRole('heading', { level: 1, name: /^Run run_1/ });
    expect(html).toHaveAttribute('data-view', 'developer');
  });

  it('REQ-359: a saved choice wins over the role default', async () => {
    window.localStorage.setItem('relay.appearance.view', 'developer');
    renderSignedIn({ hash: '#/runs/run_1', routes: { ...sessionAs('approver'), ...runRoute } });
    await screen.findByRole('heading', { level: 1, name: /^Run run_1/ });
    expect(html).toHaveAttribute('data-view', 'developer');
  });

  it('REQ-359: Appearance shows the role default and says how the default is picked', async () => {
    renderSignedIn({ hash: '#/settings/appearance', routes: sessionAs('viewer') });
    const view = await screen.findByLabelText('View');
    expect(view).toHaveValue('simple');
    expect(view).toHaveAccessibleDescription(/approvers and viewers start in Simple/);
  });

  it('REQ-359: Shift+D from a role default saves the switch as a choice', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/runs/run_1', routes: { ...sessionAs('viewer'), ...runRoute } });
    await screen.findByRole('heading', { level: 1, name: 'Run' });
    await user.keyboard('{Shift>}D{/Shift}');
    expect(html).toHaveAttribute('data-view', 'developer');
    expect(window.localStorage.getItem('relay.appearance.view')).toBe('developer');
  });

  it('REQ-359: signing out and in as someone with another role moves the default in the same tab', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        ...sessionAs('admin'),
        ...runRoute,
        'POST /auth/logout': () => new Response(null, { status: 204 }),
        'POST /auth/login': () => json(200, { ...TEST_SESSION, workspace_role: 'viewer' }),
      },
    });
    await screen.findByRole('heading', { level: 1, name: /^Run run_1/ });
    expect(html).toHaveAttribute('data-view', 'developer');
    await user.click(await screen.findByRole('button', { name: 'Ops' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    await user.type(await screen.findByLabelText('Email'), 'ops@example.com');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery staple');
    await user.type(screen.getByLabelText('Authenticator code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    // The role comes from the sign-in answer itself: signed out, the default is Developer.
    await screen.findByRole('heading', { level: 1, name: 'Run' });
    expect(html).toHaveAttribute('data-view', 'simple');
    expect(window.localStorage.getItem('relay.appearance.view')).toBeNull();
  });

  it('REQ-359: the demo token stays in the Developer view', async () => {
    renderConsole({ hash: '#/runs/run_1', routes: runRoute });
    await screen.findByRole('heading', { level: 1, name: 'Run run_1' });
    expect(html).toHaveAttribute('data-view', 'developer');
  });
});

const approval: Approval = {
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

const approvalRoutes = {
  'GET /approvals?status=pending&limit=50': () =>
    json(200, { approvals: [approval], next_cursor: null }),
  'GET /runs/run_apr_1?steps=summary': () =>
    json(200, {
      ...runOf('wf_expense_approval', {
        run_id: 'run_apr_1',
        status: 'waiting_approval',
        input: { amount: 250, requester: 'ana@example.com' },
      }),
      steps: [],
    }),
  'GET /runs/run_apr_1/steps/1': () =>
    json(
      200,
      stepOf({ step_seq: 1, node_id: 'classify', type: 'ai', output: { category: 'travel' } }),
    ),
};

describe('approvals pane in the Simple view (REQ-359)', () => {
  it('REQ-359: an approver sees the decision in plain words, with ids and JSON tucked away', async () => {
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: { ...sessionAs('approver'), ...approvalRoutes },
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval' });
    expect(within(pane).getByRole('heading', { name: 'Approval' })).toBeVisible();
    expect(within(pane).getByRole('link', { name: 'Open the run' })).toHaveAttribute(
      'href',
      '#/runs/run_apr_1',
    );
    expect(within(pane).getByText('finance_gate, step 2')).not.toBeVisible();
    expect(within(pane).getByText('apr_1', { selector: 'dd' })).not.toBeVisible();
    expect(within(pane).getByText('run_apr_1', { selector: 'dd' })).not.toBeVisible();
    const input = await within(pane).findByRole('group', { name: 'Trigger input' });
    expect(input).toHaveTextContent('ana@example.com');
    expect(input).not.toHaveTextContent('"amount"');
    expect(
      await within(pane).findByRole('group', { name: 'Output of step 1, classify' }),
    ).not.toHaveTextContent('"category"');
    expect(within(pane).getByRole('button', { name: 'Approve' })).toBeVisible();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-359: the Developer view keeps the approval id, run id, gate and JSON in place', async () => {
    renderSignedIn({
      hash: '#/approvals?approval=apr_1',
      routes: { ...sessionAs('admin'), ...approvalRoutes },
    });
    const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
    // The gate stays in the main list, straight after the run, as before the Simple view.
    const gate = within(pane).getByText('finance_gate, step 2');
    expect(gate).toBeVisible();
    expect(gate.previousElementSibling).toHaveTextContent('Gate');
    expect(gate.previousElementSibling?.previousElementSibling).toHaveTextContent('run_apr_1');
    expect(within(pane).queryByText(/^Technical details/)).toBeNull();
    expect(within(pane).queryByRole('link', { name: 'Open the run' })).toBeNull();
    expect(await within(pane).findByRole('group', { name: 'Trigger input' })).toHaveTextContent(
      '"amount": 250',
    );
  });
});
