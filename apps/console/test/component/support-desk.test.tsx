// @vitest-environment jsdom
import '../support/dom.js';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { json, type Responder } from '../support/fake-api.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const hash = '#/showcases/support';
const desk = '/showcases/support-data';
const ticket = { ticket_id: 'tkt_9001', status: 'open' };
const ready: Responder = () =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_SUPPORT_DESK',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'Support desk',
      },
    ],
  });
const routes: Record<string, Responder> = {
  'GET /ops/flags': ready,
  [`GET ${desk}/tickets`]: () => json(200, { tickets: [ticket], next_after: 'tkt_9001' }),
  [`GET ${desk}/tickets?after=tkt_9001`]: () =>
    json(200, { tickets: [{ ticket_id: 'tkt_9002', status: 'closed' }], next_after: null }),
  [`GET ${desk}/tickets/tkt_9001/context`]: () =>
    json(200, {
      ticket: { ...ticket, subject: 'Damaged speaker', body: 'Please reply to a***@example.org' },
      customer: { name: 'Ari', email: 'a***@example.org', phone: '***1234' },
      order: null,
      recent_orders: [],
      history: [],
    }),
};

it('REQ-548: a default-off deployment does not request desk data', async () => {
  const { calls } = renderSignedIn({ hash });
  await screen.findByText('Support desk is unavailable.');
  expect(calls.some(({ path }) => path.startsWith(desk))).toBe(false);
});

it('REQ-548: a demo-token tab pages through tickets and opens only masked context', async () => {
  const { calls } = renderConsole({ hash, routes });
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  expect(await screen.findByText('Damaged speaker')).toBeVisible();
  expect(screen.getByText('Please reply to a***@example.org')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  expect(await screen.findByRole('button', { name: 'tkt_9002' })).toBeVisible();
  expect(calls.some(({ path }) => path.endsWith('/tkt_9001'))).toBe(false);
});

it.each(['approve', 'reject'] as const)(
  'REQ-548: triage shows the draft, citations and check and accepts one %s decision',
  async (decision) => {
    let status = 'pending';
    const view = renderSignedIn({
      hash,
      routes: {
        ...routes,
        'POST /workflows/wf_trustdesk_triage/trigger': () => json(202, { run_id: 'run_desk' }),
        'GET /runs/run_desk': () =>
          json(200, {
            status: 'waiting_approval',
            steps: [
              {
                node_id: 'draft',
                output: { reply: 'Please send a photo.', citations: ['KB-RETURNS-001#1'] },
              },
              { node_id: 'check', output: { body: { pass: true, issues: [] } } },
              { node_id: 'approve_reply', approval_id: 'apr_desk' },
            ],
          }),
        'GET /approvals/apr_desk': () => json(200, { status, run_id: 'run_desk' }),
        [`POST /approvals/apr_desk/${decision}`]: () => {
          status = decision === 'approve' ? 'approved' : 'rejected';
          return json(200, { status });
        },
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
    expect(await screen.findByText('Please send a photo.')).toBeVisible();
    expect(screen.getByText('KB-RETURNS-001#1')).toBeVisible();
    expect(screen.getByText('Draft check passed.')).toBeVisible();
    const button = await screen.findByRole('button', { name: new RegExp(`^${decision}$`, 'i') });
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByText(decision === 'approve' ? 'Reply approved.' : 'Reply rejected.');
    expect(
      view.calls.filter(({ method, path }) => method === 'POST' && path.startsWith('/approvals/')),
    ).toHaveLength(1);
    expect(view.calls.find(({ method }) => method === 'POST')?.body).toBe(
      JSON.stringify({ input: { ticket_id: 'tkt_9001' } }),
    );
  },
);

it('REQ-548: Eval loads the latest report on opening and handles a missing report', async () => {
  let report: object | null = null;
  const { calls } = renderConsole({
    hash,
    routes: { ...routes, [`GET ${desk}/eval`]: () => json(200, { report }) },
  });
  await screen.findByRole('button', { name: 'tkt_9001' });
  expect(calls.some(({ path }) => path.endsWith('/eval'))).toBe(false);
  fireEvent.click(screen.getByRole('tab', { name: 'Eval' }));
  await screen.findByText('No evaluation report is available yet.');
  fireEvent.click(screen.getByRole('tab', { name: 'Tickets' }));
  report = { total: 12, passed: 11 };
  fireEvent.click(screen.getByRole('tab', { name: 'Eval' }));
  await waitFor(() => expect(screen.getByText(/"passed": 11/)).toBeVisible());
});

it('REQ-548: a failed draft check shows escalation and hides a draft containing personal data', async () => {
  const { calls } = renderConsole({
    hash,
    routes: {
      ...routes,
      'POST /workflows/wf_trustdesk_triage/trigger': () =>
        json(202, { run_id: 'run_failed_check' }),
      'GET /runs/run_failed_check': () =>
        json(200, {
          status: 'succeeded',
          steps: [
            { node_id: 'draft', output: { reply: 'Write to ari@example.org', citations: [] } },
            {
              node_id: 'check',
              output: { body: { pass: false, issues: [{ code: 'pii_leak', detail: 'email' }] } },
            },
            { node_id: 'escalate_check_failed', output: { body: { reason: 'check_failed' } } },
          ],
        }),
    },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
  expect(await screen.findByText('Draft check failed.')).toBeVisible();
  expect(screen.getByText('Escalated. The draft failed its checks.')).toBeVisible();
  expect(screen.queryByText(/ari@example.org/)).not.toBeInTheDocument();
  expect(calls.some(({ path }) => path.startsWith('/approvals/'))).toBe(false);
});
