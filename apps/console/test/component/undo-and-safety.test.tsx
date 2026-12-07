// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, SecretVersion } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { openRun, pageHeading, renderConsole, renderSignedIn } from '../support/render.js';

const DATE = '2026-11-29T10:00:00Z';
const KEY = {
  id: 'key_1',
  name: 'Deploy',
  prefix: 'rly_test_example',
  scopes: ['runs:read'],
  created_at: DATE,
  expires_at: null,
  revoked_at: null,
  last_used_at: null,
};
const SECRET = {
  name: 'DEPLOY',
  version: 1,
  status: 'active',
  created_at: DATE,
  revoked_at: null,
} satisfies SecretVersion;

const posts = (calls: Recorded[]) => calls.filter((c) => c.method === 'POST').map((c) => c.path);

describe('type-to-confirm', () => {
  it('REQ-362: revoking an API key is enabled only once the key name is typed', async () => {
    const user = userEvent.setup();
    let key: typeof KEY | (Omit<typeof KEY, 'revoked_at'> & { revoked_at: string }) = KEY;
    const { calls } = renderSignedIn({
      hash: '#/settings/api-keys',
      routes: {
        'GET /api-keys': () => json(200, { api_keys: [key] }),
        'POST /api-keys/key_1/revoke': () => {
          key = { ...KEY, revoked_at: DATE };
          return json(200, key);
        },
      },
    });
    await pageHeading('API keys');
    const trigger = await screen.findByRole('button', { name: 'Revoke Deploy' });
    await user.click(trigger);
    const dialog = await screen.findByRole('alertdialog', { name: 'Revoke API key?' });
    const field = within(dialog).getByRole('textbox', { name: 'Type Deploy to confirm' });
    const confirm = within(dialog).getByRole('button', { name: 'Revoke' });
    await waitFor(() => {
      expect(field).toHaveFocus();
    });
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    // The dialog alone: Base UI hides the page behind it with aria-hidden, which axe flags in jsdom.
    expect(await axeViolations(dialog)).toEqual([]);

    await user.type(field, 'deploy{Enter}');
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    // Still reachable by Tab, and pressing it early sends nothing.
    await user.click(confirm);
    expect(posts(calls)).toEqual([]);

    // Escape clears what was typed, so the next confirm starts empty.
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
    await user.click(trigger);
    const again = await screen.findByRole('alertdialog', { name: 'Revoke API key?' });
    const empty = within(again).getByRole('textbox', { name: 'Type Deploy to confirm' });
    expect(empty).toHaveValue('');

    await user.type(empty, ' Deploy {Enter}');
    expect(await screen.findByText('Revoked')).toBeInTheDocument();
    expect(posts(calls)).toEqual(['/api-keys/key_1/revoke']);
  });

  it('REQ-362: revoking a secret version is enabled only once the secret name is typed', async () => {
    const user = userEvent.setup();
    let version: SecretVersion = SECRET;
    const { calls } = renderSignedIn({
      hash: '#/settings/secrets',
      routes: {
        'GET /secrets': () =>
          json(200, {
            secrets: [{ name: 'DEPLOY', current_version: 1, versions: 1, updated_at: DATE }],
          }),
        'GET /secrets/DEPLOY': () =>
          json(200, { name: 'DEPLOY', current_version: 1, versions: [version] }),
        'POST /secrets/DEPLOY/versions/1/revoke': () => {
          version = { ...SECRET, status: 'revoked', revoked_at: DATE };
          return json(200, version);
        },
      },
    });
    await pageHeading(/secrets/i);
    await user.click(await screen.findByRole('button', { name: 'Versions for DEPLOY' }));
    await user.click(await screen.findByRole('button', { name: 'Revoke DEPLOY version 1' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Revoke secret version?' });
    const confirm = within(dialog).getByRole('button', { name: 'Revoke' });
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Type DEPLOY to confirm' }),
      'DEPLOY',
    );
    expect(confirm).toHaveAttribute('aria-disabled', 'false');
    await user.click(confirm);
    expect(await screen.findByText('Revoked', { exact: true })).toBeInTheDocument();
    expect(posts(calls)).toEqual(['/secrets/DEPLOY/versions/1/revoke']);
  });

  it('REQ-362: a name a text field can’t hold exactly still matches once typed', async () => {
    const user = userEvent.setup();
    const odd = { ...KEY, name: 'ci\n de\u0301ploy' };
    const { calls } = renderSignedIn({
      hash: '#/settings/api-keys',
      routes: {
        'GET /api-keys': () => json(200, { api_keys: [odd] }),
        'POST /api-keys/key_1/revoke': () => json(200, { ...odd, revoked_at: DATE }),
      },
    });
    await pageHeading('API keys');
    await user.click(await screen.findByRole('button', { name: /^Revoke ci/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Revoke API key?' });
    await user.type(within(dialog).getByRole('textbox'), 'ci d\u00e9ploy');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => {
      expect(posts(calls)).toEqual(['/api-keys/key_1/revoke']);
    });
  });
});

describe('cancel run', () => {
  const routes = (calls: { cancelled: boolean }) => ({
    'GET /runs/run_1': () =>
      json(
        200,
        calls.cancelled
          ? { ...runOf('wf_slow_fulfillment'), status: 'cancelled', finished_at: DATE }
          : runOf('wf_slow_fulfillment'),
      ),
    'POST /runs/run_1/cancel': () => {
      calls.cancelled = true;
      return json(200, { run_id: 'run_1', status: 'cancelled' });
    },
  });

  it('REQ-362: a signed-in cancel names what happens to the run before anything is sent', async () => {
    const user = userEvent.setup();
    const state = { cancelled: false };
    const { calls } = renderSignedIn({ hash: '#/runs/run_1', routes: routes(state) });
    await openRun('run_1');
    const trigger = await screen.findByRole('button', { name: 'Cancel run' });
    await user.click(trigger);
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel run run_1?' });
    expect(dialog).toHaveAccessibleDescription(/stops at its next checkpoint/);
    expect(dialog).toHaveAccessibleDescription(/can’t be resumed/);
    expect(await axeViolations(dialog)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Keep running' }));
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
    expect(posts(calls)).toEqual([]);

    await user.click(trigger);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
    expect(posts(calls)).toEqual([]);

    await user.click(trigger);
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel run' }),
    );
    expect(await screen.findByText('The run was cancelled.')).toBeVisible();
    expect(posts(calls)).toEqual(['/runs/run_1/cancel']);
  });

  it('REQ-362, REQ-035: a token tab keeps the one-click cancel', async () => {
    const user = userEvent.setup();
    const state = { cancelled: false };
    const { calls } = renderConsole({ hash: '#/runs/run_1', routes: routes(state) });
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByText('The run was cancelled.')).toBeVisible();
    expect(posts(calls)).toEqual(['/runs/run_1/cancel']);
  });
});

it('REQ-362: a decision is sent when its confirm is pressed, with no undo window', async () => {
  const user = userEvent.setup();
  const approval: Approval = {
    id: 'apr_1',
    run_id: 'run_apr_1',
    workflow_id: 'wf_expense_approval',
    node_id: 'finance_gate',
    step_seq: 2,
    message: 'Expense needs approval',
    status: 'pending',
    decided_by: null,
    decided_at: null,
    created_at: DATE,
  };
  let decided = false;
  const { calls } = renderSignedIn({
    hash: '#/approvals?approval=apr_1',
    routes: {
      'GET /approvals?status=pending&limit=50': () =>
        json(200, { approvals: decided ? [] : [approval], next_cursor: null }),
      'GET /runs/run_apr_1?steps=summary': () =>
        json(200, { ...runOf('wf_expense_approval', { run_id: 'run_apr_1' }), steps: [] }),
      'GET /runs/run_apr_1/steps/1': () =>
        json(200, stepOf({ step_seq: 1, node_id: 'classify', type: 'ai_classify' })),
      'POST /approvals/apr_1/approve': () => {
        decided = true;
        return json(200, {
          ...approval,
          status: 'approved',
          decided_by: 'usr_1',
          decided_at: DATE,
          run_status: 'waiting_approval',
        });
      },
    },
  });
  const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
  await user.click(within(pane).getByRole('button', { name: 'Approve' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
  expect(dialog).toHaveAccessibleDescription(/Run run_apr_1, gate finance_gate/);
  await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
  await waitFor(() => {
    expect(posts(calls)).toEqual(['/approvals/apr_1/approve']);
  });
  expect(await screen.findByText(/Approved apr_1/)).toBeInTheDocument();
  // Long enough for any toast to have arrived; none offers to take the decision back.
  await new Promise((r) => setTimeout(r, 300));
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Notifications' })).not.toHaveTextContent(/Undo/);
});
