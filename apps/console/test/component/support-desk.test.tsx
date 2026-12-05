// @vitest-environment jsdom
import '../support/dom.js';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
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
  await waitFor(() => {
    expect(screen.getByText(/"passed": 11/)).toBeVisible();
  });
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

function later(): { promise: Promise<Response>; resolve: (response: Response) => void } {
  let resolve: (response: Response) => void = () => undefined;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const twoTickets: Record<string, Responder> = {
  ...routes,
  [`GET ${desk}/tickets`]: () =>
    json(200, { tickets: [ticket, { ticket_id: 'tkt_9002', status: 'open' }], next_after: null }),
  [`GET ${desk}/tickets/tkt_9002/context`]: () =>
    json(200, {
      ticket: {
        ticket_id: 'tkt_9002',
        status: 'open',
        subject: 'Late parcel',
        body: 'Where is it?',
      },
      customer: { name: 'Bo', email: 'b***@example.org' },
      order: null,
      recent_orders: [],
      history: [],
    }),
};
const waiting: Record<string, Responder> = {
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
};

it('REQ-548: a decision still in flight keeps both buttons locked after switching tickets and back', async () => {
  const decided = later();
  const view = renderSignedIn({
    hash,
    routes: {
      ...twoTickets,
      ...waiting,
      'GET /approvals/apr_desk': () => json(200, { status: 'pending', run_id: 'run_desk' }),
      'POST /approvals/apr_desk/approve': () => decided.promise,
      'POST /approvals/apr_desk/reject': () => json(200, { status: 'rejected' }),
    },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  fireEvent.click(screen.getByRole('button', { name: 'tkt_9002' }));
  expect(await screen.findByText('Late parcel')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'tkt_9001' }));
  // Triage for tkt_9002 was never started, so its run stays unknown and tkt_9001 keeps its own.
  const reject = await screen.findByRole('button', { name: 'Reject' });
  expect(reject).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  fireEvent.click(reject);
  decided.resolve(json(200, { status: 'approved' }));
  expect(await screen.findByText('Reply approved.')).toBeVisible();
  expect(
    view.calls.filter(({ method, path }) => method === 'POST' && path.startsWith('/approvals/')),
  ).toHaveLength(1);
});

it('REQ-548: leaving for the run page and coming back keeps the ticket on its run', async () => {
  const view = renderSignedIn({ hash, routes: { ...routes, ...waiting } });
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
  fireEvent.click(await screen.findByRole('link', { name: 'View run' }));
  await waitFor(() => {
    expect(window.location.hash).toBe('#/runs/run_desk');
  });
  window.location.hash = hash;
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  expect(await screen.findByText('Please send a photo.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Triage' })).not.toBeInTheDocument();
  expect(view.calls.filter(({ method }) => method === 'POST')).toHaveLength(1);
});

it('REQ-548: a retried triage after leaving the page reuses the first idempotency key', async () => {
  let attempts = 0;
  const started = later();
  const view = renderSignedIn({
    hash,
    routes: {
      ...routes,
      ...waiting,
      'POST /workflows/wf_trustdesk_triage/trigger': () => {
        attempts += 1;
        return attempts === 1
          ? json(503, { error: { code: 'unavailable', message: 'Down' } })
          : started.promise;
      },
    },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
  await waitFor(() => {
    expect(attempts).toBe(1);
  });
  window.location.hash = '#/runs';
  await screen.findByRole('heading', { level: 1, name: 'Runs' });
  window.location.hash = hash;
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
  await waitFor(() => {
    expect(attempts).toBe(2);
  });
  // Away and back again while the second try is in flight: the button stays locked.
  window.location.hash = '#/runs';
  await screen.findByRole('heading', { level: 1, name: 'Runs' });
  window.location.hash = hash;
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  expect(await screen.findByRole('button', { name: 'Starting triage…' })).toBeDisabled();
  started.resolve(json(202, { run_id: 'run_desk' }));
  expect(await screen.findByText('Please send a photo.')).toBeVisible();
  const keys = view.calls
    .filter(({ method }) => method === 'POST')
    .map(({ headers }) => headers.get('idempotency-key'));
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
});

it('REQ-548: ending the credential forgets which tickets have runs', async () => {
  const view = renderConsole({ hash, routes: { ...routes, ...waiting } });
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
  await screen.findByText('Please send a photo.');
  expect(view.queryClient.getQueryData(['support-desk', 'triages'])).toBeDefined();
  act(() => {
    view.tokens.clear();
  });
  expect(view.queryClient.getQueryData(['support-desk', 'triages'])).toBeUndefined();
});

it('REQ-548: a triage answer arriving after the credential ends is not kept', async () => {
  const started = later();
  const view = renderConsole({
    hash,
    routes: {
      ...routes,
      ...waiting,
      'POST /workflows/wf_trustdesk_triage/trigger': () => started.promise,
    },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
  await waitFor(() => {
    expect(view.calls.some(({ method }) => method === 'POST')).toBe(true);
  });
  act(() => {
    view.tokens.clear();
  });
  started.resolve(json(202, { run_id: 'run_desk' }));
  await waitFor(() => {
    expect(view.queryClient.isMutating()).toBe(0);
  });
  await new Promise((done) => setTimeout(done, 20));
  expect(view.queryClient.getQueryData(['support-desk', 'triages'])).toBeUndefined();
});

it('REQ-548: an approval poll from before the decision does not bring the buttons back', async () => {
  const decided = later();
  const slowPoll = later();
  let gets = 0;
  const view = renderSignedIn({
    hash,
    routes: {
      ...twoTickets,
      ...waiting,
      'GET /approvals/apr_desk': () => {
        gets += 1;
        return gets === 1 ? json(200, { status: 'pending', run_id: 'run_desk' }) : slowPoll.promise;
      },
      'POST /approvals/apr_desk/approve': () => decided.promise,
    },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  fireEvent.click(screen.getByRole('button', { name: 'tkt_9002' }));
  await screen.findByText('Late parcel');
  fireEvent.click(screen.getByRole('button', { name: 'tkt_9001' }));
  await waitFor(() => {
    expect(gets).toBe(2);
  });
  decided.resolve(json(200, { status: 'approved' }));
  expect(await screen.findByText('Reply approved.')).toBeVisible();
  slowPoll.resolve(json(200, { status: 'pending', run_id: 'run_desk' }));
  await new Promise((done) => setTimeout(done, 20));
  expect(screen.getByText('Reply approved.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  expect(
    view.calls.filter(({ method, path }) => method === 'POST' && path.startsWith('/approvals/')),
  ).toHaveLength(1);
});

it('REQ-548: a decision answer arriving after the credential ends is not kept', async () => {
  const decided = later();
  const view = renderConsole({
    hash,
    routes: {
      ...routes,
      ...waiting,
      'GET /approvals/apr_desk': () => json(200, { status: 'pending', run_id: 'run_desk' }),
      'POST /approvals/apr_desk/approve': () => decided.promise,
    },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  act(() => {
    view.tokens.clear();
  });
  decided.resolve(json(200, { status: 'approved' }));
  await new Promise((done) => setTimeout(done, 20));
  expect(view.queryClient.getQueryCache().findAll({ queryKey: ['support-desk'] })).toEqual([]);
});

it('REQ-548: an eligible refund parks on the review gate, and the desk decides it with a note', async () => {
  const view = renderConsole({
    hash,
    routes: {
      ...routes,
      ...waiting,
      'GET /runs/run_desk': () =>
        json(200, {
          status: 'waiting_approval',
          steps: [
            { node_id: 'draft', output: { reply: 'Please send a photo.', citations: [] } },
            { node_id: 'check', output: { body: { pass: true, issues: [] } } },
            { node_id: 'approve_review', approval_id: 'apr_review' },
          ],
        }),
      'GET /approvals/apr_review': () => json(200, { status: 'pending', run_id: 'run_desk' }),
      'POST /approvals/apr_review/approve': () => json(200, { status: 'approved' }),
    },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'tkt_9001' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Triage' }));
  expect(
    await screen.findByText("Approving also starts a refund review for the ticket's order."),
  ).toBeVisible();
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  expect(await screen.findByText('Reply approved.')).toBeVisible();
  expect(view.calls.some(({ path }) => path === '/approvals/apr_review/approve')).toBe(true);
});

it('REQ-548: the view tabs are one Tab stop and the arrow keys switch them', async () => {
  renderConsole({
    hash,
    routes: { ...routes, [`GET ${desk}/eval`]: () => json(200, { report: null }) },
  });
  const tickets = await screen.findByRole('tab', { name: 'Tickets' });
  const evalTab = screen.getByRole('tab', { name: 'Eval' });
  expect(tickets).toHaveAttribute('aria-selected', 'true');
  expect(evalTab).toHaveAttribute('tabindex', '-1');
  fireEvent.keyDown(tickets, { key: 'ArrowRight' });
  expect(evalTab).toHaveFocus();
  expect(evalTab).toHaveAttribute('aria-selected', 'true');
  expect(await screen.findByText('No evaluation report is available yet.')).toBeVisible();
  expect(screen.getByRole('tabpanel', { name: 'Eval' })).toBeVisible();
  fireEvent.keyDown(evalTab, { key: 'Home' });
  expect(tickets).toHaveFocus();
  expect(screen.getByRole('tabpanel', { name: 'Tickets' })).toBeVisible();
});
