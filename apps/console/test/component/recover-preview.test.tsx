// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RecoveryPreview } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { openRun, renderConsole, renderSignedIn } from '../support/render.js';

const failed = runOf('wf_slow_fulfillment', {
  run_id: 'run_failed',
  status: 'failed',
  trigger_type: 'manual',
  input: { order_id: 'A-1' },
  finished_at: '2026-11-30T10:00:05.000Z',
  duration_ms: 5000,
  error: { code: 'http_error', message: 'upstream 500' },
});

const stripe = { support: 'honoured', source: 'vendor', by: 'Stripe' } as const;
const email = { support: 'not_honoured', source: 'connection', by: 'mailer' } as const;

const eligible: RecoveryPreview = {
  outcome: 'eligible',
  restart: { node_id: 'send_email', step_seq: 3 },
  carried_step_count: 2,
  skipped_effects: [],
  gate: { node_id: 'gate', step_seq: 2, action: 'reask' },
  remaining_steps: 4,
  impact: {
    carried: [{ node_id: 'refund', step_seq: 1, badge: stripe }],
    runs_again: [{ node_id: 'send_email', step_seq: 3, badge: email }],
    gates_asked_again: [{ node_id: 'gate', step_seq: 2, action: 'reask' }],
    blocked: [],
  },
};

const blocked: RecoveryPreview = {
  outcome: 'ineligible',
  reason: 'unknown_dispatch_outcome',
  impact: {
    carried: [],
    runs_again: [],
    gates_asked_again: [],
    blocked: [
      { node_id: 'refund', step_seq: 1, badge: stripe, reason: 'unknown_dispatch_outcome' },
    ],
  },
};

const recoveryOn = {
  profile: 'production',
  flags: [
    {
      name: 'RELAY_RECOVERY',
      value: true,
      source: 'env',
      graded: 'forced_off',
      description: 'recovery',
    },
  ],
};

function open(plan: RecoveryPreview, flags: unknown = recoveryOn) {
  return renderSignedIn({
    hash: '#/runs/run_failed',
    routes: {
      'GET /ops/flags': () => json(200, flags),
      'GET /runs/run_failed': () => json(200, failed),
      'GET /runs/run_failed/rerun/preview': () =>
        json(200, {
          already_happened: [],
          may_have_happened: [],
          could_happen: [],
          gates: [],
          may_repeat_up_to: 0,
          idempotency_key_format: '{run_id}:{step_seq}',
        }),
      'GET /runs/run_failed/recover': () => json(200, plan),
      'POST /runs/run_failed/recover': () =>
        json(202, { run_id: 'run_child', status: 'queued', recovery_of: 'run_failed' }),
    },
  });
}

describe('recovery preview (REQ-582)', () => {
  it('REQ-582: lists carried, runs again, gates asked again and blocked steps, each with its badge', async () => {
    const user = userEvent.setup();
    const { calls } = open(eligible);
    await openRun('run_failed');
    await user.click(await screen.findByRole('button', { name: 'Recover' }));
    const dialogEl = await screen.findByRole('alertdialog');
    const dialog = within(dialogEl);
    expect(await dialog.findByRole('list', { name: "Carried, won't run" })).toHaveTextContent(
      'refund (step 1): already sent (within one run, sent once)',
    );
    expect(dialog.getByRole('list', { name: 'Runs again' })).toHaveTextContent(
      'send_email (step 3): new key (within one run, may repeat)',
    );
    expect(dialog.getByRole('list', { name: 'Gates asked again' })).toHaveTextContent(
      'gate (step 2)',
    );
    expect(dialog.getByRole('list', { name: 'Blocked' })).toHaveTextContent('None');
    expect(await axeViolations(dialogEl)).toEqual([]);

    await user.click(dialog.getByRole('button', { name: 'Recover' }));
    expect(await screen.findByRole('link', { name: 'Open run run_child' })).toBeInTheDocument();
    const post = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/recover'));
    expect(post.map((c) => c.body)).toEqual([JSON.stringify({ confirm: true })]);
  });

  it('REQ-582: a blocked step keeps Recover disabled and says how to resolve it', async () => {
    const user = userEvent.setup();
    const { calls } = open(blocked);
    await openRun('run_failed');
    await user.click(await screen.findByRole('button', { name: 'Recover' }));
    const dialogEl = await screen.findByRole('alertdialog');
    const dialog = within(dialogEl);
    const alert = await dialog.findByRole('alert');
    expect(alert).toHaveTextContent('Recovery is blocked.');
    expect(alert).toHaveTextContent('refund (step 1) may have sent before the run failed');
    expect(alert).toHaveTextContent('check the target for that send');
    expect(
      within(alert).getByRole('link', { name: 'check before it sends (opens in a new tab)' }),
    ).toHaveAttribute('href', expect.stringContaining('docs/integrations.md#6-'));
    expect(dialog.getByRole('list', { name: 'Blocked' })).toHaveTextContent(
      'refund (step 1): may have sent, and a new key would send it again (within one run, sent once)',
    );
    expect(dialog.getByRole('button', { name: 'Recover' })).toBeDisabled();
    expect(await axeViolations(dialogEl)).toEqual([]);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('REQ-582: an already recovered run links to its recovery and cannot be recovered again', async () => {
    const user = userEvent.setup();
    open({
      outcome: 'existing_child',
      run_id: 'run_child',
      status: 'running',
      recovery_of: 'run_failed',
    });
    await openRun('run_failed');
    await user.click(await screen.findByRole('button', { name: 'Recover' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(await dialog.findByRole('link', { name: 'Open run run_child' })).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Recover' })).toBeDisabled();
  });

  it('REQ-582: without RELAY_RECOVERY there is no Recover button and no plan request', async () => {
    const { calls } = open(eligible, { profile: 'production', flags: [] });
    expect(await screen.findByRole('button', { name: 'Re-run' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Recover' })).toBeNull();
    expect(calls.some((c) => c.path.includes('/recover'))).toBe(false);
  });

  it('REQ-582: another profile with RELAY_RECOVERY set shows no Recover button and asks for no plan', async () => {
    const { calls } = open(eligible, { ...recoveryOn, profile: 'graded' });
    expect(await screen.findByRole('button', { name: 'Re-run' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Recover' })).toBeNull();
    expect(calls.some((c) => c.path.includes('/recover'))).toBe(false);
  });

  it('REQ-582: a token tab keeps v1 calls: no flags read, no Recover button', async () => {
    const { calls } = renderConsole({
      hash: '#/runs/run_failed',
      routes: { 'GET /runs/run_failed': () => json(200, failed) },
    });
    expect((await screen.findAllByText(/run_failed/)).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Recover' })).toBeNull();
    expect(calls.some((c) => c.path === '/ops/flags' || c.path.includes('/recover'))).toBe(false);
  });

  it('REQ-582: an eligible plan from an api without impact lists still offers Recover', async () => {
    const user = userEvent.setup();
    open({ ...eligible, impact: undefined });
    await openRun('run_failed');
    await user.click(await screen.findByRole('button', { name: 'Recover' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(await dialog.findByText(/Restarts at send_email \(step 3\)/)).toBeInTheDocument();
    expect(dialog.queryByRole('list', { name: 'Blocked' })).toBeNull();
    expect(dialog.getByRole('button', { name: 'Recover' })).toBeEnabled();
  });
});

describe('recovery preview of a checked-first send (REQ-481)', () => {
  it('REQ-481: the send that may have landed says its lookup decides, and the lookup and check claim no key', async () => {
    const user = userEvent.setup();
    const order = { support: 'honoured', source: 'node_type', by: 'order_action' } as const;
    open({
      outcome: 'eligible',
      restart: { node_id: 'refund_lookup', step_seq: 2 },
      carried_step_count: 1,
      skipped_effects: [],
      gate: { node_id: 'gate', step_seq: 1, action: 'reask' },
      remaining_steps: 4,
      impact: {
        carried: [],
        runs_again: [
          { node_id: 'refund_lookup', step_seq: 2, badge: null },
          { node_id: 'refund_check', step_seq: 3, badge: null },
          { node_id: 'refund', step_seq: 4, badge: order, checked_first: true },
        ],
        gates_asked_again: [{ node_id: 'gate', step_seq: 1, action: 'reask' }],
        blocked: [],
      },
    });
    await openRun('run_failed');
    await user.click(await screen.findByRole('button', { name: 'Recover' }));
    const dialogEl = await screen.findByRole('alertdialog');
    const dialog = within(dialogEl);
    const items = within(await dialog.findByRole('list', { name: 'Runs again' }))
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items).toEqual([
      'refund_lookup (step 2)',
      'refund_check (step 3)',
      'refund (step 4): may have sent; sends only if its lookup finds it did not (within one run, sent once)',
    ]);
    expect(dialog.getByRole('button', { name: 'Recover' })).not.toBeDisabled();
    expect(await axeViolations(dialogEl)).toEqual([]);
  });
});
