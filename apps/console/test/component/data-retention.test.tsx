// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { queryKeys } from '../../src/hooks/query-keys.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const PAGE = '#/settings/admin/data';
const RETENTION = '/settings/retention';
const AUDIT = 'GET /audit-events?limit=1';
const flags = (profile: string, value: boolean) =>
  json(200, {
    profile,
    flags: [
      {
        name: 'RELAY_RETENTION',
        value,
        source: 'env',
        graded: 'forced_off',
        description: 'Run retention',
      },
    ],
  });
const settings = (run_retention_days: number | null) => json(200, { run_retention_days });
const routes: Record<string, Responder> = {
  'GET /ops/flags': () => flags('production', true),
  'GET /settings/retention': () => settings(90),
};

it('REQ-441: retention and both erasures are titled panels', async () => {
  renderSignedIn({ hash: '#/settings/admin/data', routes });
  expect(await screen.findByRole('region', { name: 'Run retention' })).toHaveAttribute(
    'data-panel',
  );
  expect(screen.getByRole('region', { name: 'Erase by run ID' })).toHaveAttribute('data-panel');
  expect(screen.getByRole('region', { name: 'Erase by subject' })).toHaveAttribute('data-panel');
});

it('REQ-441: Data navigation shows the current setting and saves days or keeps runs indefinitely', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/settings/admin',
    routes: {
      ...routes,
      'PUT /settings/retention': (call) => json(200, JSON.parse(call.body ?? 'null')),
    },
  });
  const link = await screen.findByRole('link', { name: 'Data and retention' });
  link.focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('heading', { name: 'Data and retention' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Data and retention' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  expect(await screen.findByText('90 days')).toBeInTheDocument();
  const days = screen.getByRole('spinbutton', { name: 'Retention days' });
  const save = screen.getByRole('button', { name: 'Save retention' });
  await user.clear(days);
  await user.type(days, '3651');
  expect(save).toBeDisabled();
  await user.clear(days);
  await user.type(days, '30');
  await user.click(save);
  expect(await screen.findByText('30 days')).toBeInTheDocument();
  await user.click(screen.getByRole('checkbox', { name: 'Keep finished runs indefinitely' }));
  expect(days).toBeDisabled();
  await user.click(save);
  expect(await screen.findByText('Indefinitely')).toBeInTheDocument();
  expect(screen.queryByText(/last purge/i)).not.toBeInTheDocument();
  expect(calls.filter(({ method }) => method === 'PUT').map(({ body }) => body)).toEqual([
    '{"run_retention_days":30}',
    '{"run_retention_days":null}',
  ]);
  expect(await axeViolations(document.body)).toEqual([]);
});

it.each([
  ['graded', false, true, 'The graded profile keeps finished runs indefinitely.'],
  [
    'production',
    true,
    false,
    'Only admins and owners can view or manage run retention and erasure.',
  ],
  ['production', false, true, 'Run retention and erasure are disabled for this deployment.'],
])(
  'REQ-441: %s with retention %s and Admin access %s has no data controls',
  async (profile, enabled, admin, message) => {
    const { calls } = renderSignedIn({
      hash: PAGE,
      routes: {
        ...routes,
        'GET /ops/flags': () => flags(profile, enabled),
        [AUDIT]: () =>
          admin
            ? json(200, { events: [], next_cursor: null })
            : apiError(403, 'forbidden', 'Viewer role'),
      },
    });
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save retention' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /erase/i })).not.toBeInTheDocument();
    expect(calls.some(({ path }) => path === RETENTION)).toBe(false);
  },
);

it('REQ-441: a demo-token tab cannot open Data or send its API requests', async () => {
  const { calls } = renderConsole({ hash: PAGE });
  expect(await screen.findByText('Settings need a signed-in session.')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Data and retention' })).not.toBeInTheDocument();
  expect(calls).toHaveLength(0);
});

it('REQ-441: a failed or invalid retention read can recover without hiding erasure', async () => {
  const user = userEvent.setup();
  let valid = false;
  renderSignedIn({
    hash: PAGE,
    routes: {
      ...routes,
      'GET /settings/retention': () => (valid ? settings(null) : settings(0)),
    },
  });
  const alert = await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: 'Erase run' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Save retention' })).not.toBeInTheDocument();
  valid = true;
  await user.click(within(alert).getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Indefinitely')).toBeInTheDocument();
});

it('REQ-441: a rejected retention change keeps the current setting and allows a retry', async () => {
  const user = userEvent.setup();
  let available = false;
  renderSignedIn({
    hash: PAGE,
    routes: {
      ...routes,
      'GET /settings/retention': () => settings(null),
      'PUT /settings/retention': () =>
        available ? settings(90) : apiError(409, 'retention_unavailable', 'Purge login required.'),
    },
  });
  expect(await screen.findByText('Indefinitely')).toBeInTheDocument();
  const days = screen.getByRole('spinbutton', { name: 'Retention days' });
  await user.click(screen.getByRole('checkbox', { name: 'Keep finished runs indefinitely' }));
  expect(days).toBeEnabled();
  await user.type(days, '90');
  const save = screen.getByRole('button', { name: 'Save retention' });
  await user.click(save);
  expect(await screen.findByRole('alert')).toHaveTextContent('Purge login required.');
  expect(screen.getByText('Indefinitely')).toBeInTheDocument();
  expect(days).toHaveValue(90);
  available = true;
  await user.click(save);
  expect(await screen.findByText('90 days')).toBeInTheDocument();
});

it('REQ-441: Admin rechecks access before a write and blocks a demoted session', async () => {
  const user = userEvent.setup();
  let admin = true;
  const { calls } = renderSignedIn({
    hash: PAGE,
    routes: {
      ...routes,
      [AUDIT]: () =>
        admin
          ? json(200, { events: [], next_cursor: null })
          : apiError(403, 'forbidden', 'Viewer role'),
    },
  });
  expect(await screen.findByText('90 days')).toBeInTheDocument();
  await user.click(screen.getByRole('checkbox', { name: 'Keep finished runs indefinitely' }));
  admin = false;
  await user.click(screen.getByRole('button', { name: 'Save retention' }));
  expect(await screen.findByText(/only admins and owners/i)).toBeInTheDocument();
  expect(calls.filter(({ path }) => path === '/audit-events?limit=1')).toHaveLength(2);
  expect(calls.some(({ method }) => method === 'PUT')).toBe(false);
});

it('REQ-441: run erasure requires a fresh typed confirmation and displays an API refusal', async () => {
  const user = userEvent.setup();
  let live = true;
  const { calls } = renderSignedIn({
    hash: PAGE,
    routes: {
      ...routes,
      'POST /runs/run%2Fone/erase': () =>
        live
          ? apiError(409, 'run_live', 'The run is still live.')
          : json(200, { run_id: 'run/one', erased: true }),
    },
  });
  const form = within(await screen.findByRole('form', { name: 'Erase by run ID' }));
  const run = form.getByRole('textbox', { name: 'Run ID' });
  const confirmation = form.getByRole('textbox', { name: 'Type ERASE to confirm' });
  const erase = form.getByRole('button', { name: 'Erase run' });
  await user.type(run, 'run/one');
  await user.type(confirmation, 'erase');
  expect(erase).toBeDisabled();
  await user.clear(confirmation);
  await user.type(confirmation, 'ERASE');
  await user.type(run, 'x');
  expect(confirmation).toHaveValue('');
  await user.keyboard('{Backspace}');
  await user.type(confirmation, 'ERASE');
  await user.click(erase);
  expect(await form.findByRole('alert')).toHaveTextContent('The run is still live.');
  expect(confirmation).toHaveValue('');
  expect(erase).toBeDisabled();
  live = false;
  await user.type(confirmation, 'ERASE');
  await user.click(erase);
  expect(await form.findByText('Run run/one was erased.')).toBeInTheDocument();
  expect(
    calls.filter(({ method }) => method === 'POST').map(({ path, body }) => [path, body]),
  ).toEqual([
    ['/runs/run%2Fone/erase', '{"confirm":true}'],
    ['/runs/run%2Fone/erase', '{"confirm":true}'],
  ]);
});

it('REQ-441: subject erasure validates the subject and requires confirmation for each batch', async () => {
  const user = userEvent.setup();
  let first = true;
  const { calls } = renderSignedIn({
    hash: PAGE,
    routes: {
      ...routes,
      'POST /data/erasure': () => {
        const result = first
          ? { erased: 2, held: 1, live: 3, more: true }
          : { erased: 4, held: 0, live: 0, more: false };
        first = false;
        return json(200, result);
      },
    },
  });
  const form = within(await screen.findByRole('form', { name: 'Erase by subject' }));
  const subject = form.getByRole('textbox', { name: 'Subject' });
  const confirmation = form.getByRole('textbox', { name: 'Type ERASE to confirm' });
  const erase = form.getByRole('button', { name: 'Erase matching runs' });
  await user.type(subject, 'ab');
  await user.type(confirmation, 'ERASE');
  expect(erase).toBeDisabled();
  await user.clear(subject);
  await user.type(subject, 'bad"subject');
  await user.type(confirmation, 'ERASE');
  expect(erase).toBeDisabled();
  await user.clear(subject);
  await user.type(subject, ' customer@example.com ');
  expect(erase).toBeDisabled();
  await user.type(confirmation, 'ERASE');
  await user.click(erase);
  expect(await form.findByText('Erased: 2. Held: 1. Live: 3.')).toBeInTheDocument();
  expect(form.getByText(/confirm again/i)).toBeInTheDocument();
  expect(form.getByText('Retry held runs after they’re released.')).toBeInTheDocument();
  expect(form.getByText('Retry live runs after they finish.')).toBeInTheDocument();
  expect(erase).toBeDisabled();
  await user.type(confirmation, 'ERASE');
  await user.click(erase);
  expect(await form.findByText('Erased: 4. Held: 0. Live: 0.')).toBeInTheDocument();
  expect(form.getByText('No further batches indicated.')).toBeInTheDocument();
  expect(subject).toHaveValue('');
  expect(calls.filter(({ path }) => path === '/data/erasure').map(({ body }) => body)).toEqual([
    '{"subject":"customer@example.com","confirm":true}',
    '{"subject":"customer@example.com","confirm":true}',
  ]);
});

it.each([
  ['run ID', 'Run ID', 'run_1', 'Erase run', 'Run run_1 was erased.'],
  ['subject', 'Subject', 'customer_1', 'Erase matching runs', 'Erased: 1. Held: 0. Live: 0.'],
])(
  'REQ-441: erasure by %s evicts cached run and approval data',
  async (kind, field, value, button, message) => {
    const user = userEvent.setup();
    const runPage = '#/runs/run_1';
    const run = runOf('wf_slow_fulfillment', {
      status: 'succeeded',
      finished_at: '2026-11-29T10:00:00Z',
      input: { customer: 'customer_1' },
      steps: [stepOf({ step_seq: 1, node_id: 'notify', type: 'notify' })],
    });
    let erased = false;
    const { queryClient } = renderSignedIn({
      hash: runPage,
      routes: {
        ...routes,
        'GET /runs/run_1': () =>
          erased ? apiError(404, 'not_found', 'Run was not found.') : json(200, run),
        'POST /runs/run_1/erase': () => {
          erased = true;
          return json(200, { run_id: 'run_1', erased: true });
        },
        'POST /data/erasure': () => {
          erased = true;
          return json(200, { erased: 1, held: 0, live: 0, more: false });
        },
      },
    });
    expect(await screen.findByRole('table', { name: 'Step timeline' })).toBeInTheDocument();
    const approvalKey = queryKeys.approval('apr_1');
    queryClient.setQueryData(approvalKey, { run_id: 'run_1', message: 'Approve customer_1' });

    window.location.hash = PAGE;
    const form = within(await screen.findByRole('form', { name: `Erase by ${kind}` }));
    await user.type(form.getByRole('textbox', { name: field }), value);
    await user.type(form.getByRole('textbox', { name: 'Type ERASE to confirm' }), 'ERASE');
    await user.click(form.getByRole('button', { name: button }));
    expect(await form.findByText(message)).toBeInTheDocument();

    window.location.hash = runPage;
    expect(await screen.findByRole('alert')).toHaveTextContent('Run was not found.');
    expect(screen.queryByText('Trigger input')).not.toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Step timeline' })).not.toBeInTheDocument();
    expect(queryClient.getQueryState(approvalKey)).toBeUndefined();
  },
);

it('REQ-441: a full subject erasure batch with no held or live runs can be confirmed again immediately', async () => {
  const user = userEvent.setup();
  renderSignedIn({
    hash: PAGE,
    routes: {
      ...routes,
      'POST /data/erasure': () => json(200, { erased: 500, held: 0, live: 0, more: true }),
    },
  });
  const form = within(await screen.findByRole('form', { name: 'Erase by subject' }));
  const subject = form.getByRole('textbox', { name: 'Subject' });
  const confirmation = form.getByRole('textbox', { name: 'Type ERASE to confirm' });
  const erase = form.getByRole('button', { name: 'Erase matching runs' });
  await user.type(subject, 'customer_1');
  await user.type(confirmation, 'ERASE');
  await user.click(erase);

  expect(await form.findByText('Erased: 500. Held: 0. Live: 0.')).toBeInTheDocument();
  expect(form.getByText('Confirm again to erase the next batch.')).toBeInTheDocument();
  expect(form.queryByText(/wait for|retry held runs|retry live runs/i)).not.toBeInTheDocument();
  expect(subject).toHaveValue('customer_1');
  expect(confirmation).toHaveValue('');
  await user.type(confirmation, 'ERASE');
  expect(erase).toBeEnabled();
});
