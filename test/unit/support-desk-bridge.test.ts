import { expect, it, vi } from 'vitest';
import { createDeskReadHandler } from '../../examples/support-triage/desk-bridge.js';

const prefix = '/showcases/support-data';
const flags = {
  profile: 'production',
  flags: [
    {
      name: 'RELAY_SUPPORT_DESK',
      value: true,
      source: 'env',
      graded: 'forced_off',
      description: 'Desk',
    },
  ],
};

const masked = {
  ticket: {
    ticket_id: 'tkt_9001',
    status: 'open',
    subject: 'Damaged',
    body: 'Mail a***@example.org',
  },
  customer: { name: 'Ari', email: 'a***@example.org', phone: '***1234' },
  order: { order_id: 'ord_1', status: 'shipped' },
  recent_orders: [{ order_id: 'ord_0', status: 'delivered' }],
  history: [{ ticket_id: 'tkt_8001', status: 'closed', subject: 'Late' }],
};
let context: unknown = masked;

const href = (url: string | URL | Request) => (url instanceof Request ? url.url : url.toString());

function fixture() {
  context = masked;
  const upstream = vi.fn<typeof fetch>();
  upstream.mockImplementation((url) => Promise.resolve(answer(url)));
  function answer(url: string | URL | Request): Response {
    switch (new URL(href(url)).pathname) {
      case '/ops/flags':
        return Response.json(flags);
      case '/workflows/wf_trustdesk_triage':
        return Response.json({});
      case '/tickets':
        return Response.json({
          tickets: [{ ticket_id: 'tkt_9001', status: 'open', subject: 'unmasked@example.org' }],
          next_after: null,
        });
      case '/tickets/tkt_9001/context':
        return Response.json(context);
      default:
        return new Response(null, { status: 404 });
    }
  }
  const readReport = vi.fn<() => Promise<string | null>>().mockResolvedValue(null);
  const handler = createDeskReadHandler({
    relayUrl: new URL('http://relay.local'),
    trustdeskUrl: new URL('http://trustdesk.local'),
    credential: 'Bearer service-test',
    upstream,
    readReport,
  });
  return { handler, upstream, readReport };
}

it('REQ-548: the bridge checks caller access and never exposes the raw ticket endpoint or subject', async () => {
  const { handler, upstream } = fixture();
  const cookie = { cookie: 'session=example' };
  expect((await handler('GET', `${prefix}/tickets/tkt_9001`, cookie)).status).toBe(404);
  expect((await handler('POST', `${prefix}/tickets`, cookie)).status).toBe(404);
  expect(upstream).not.toHaveBeenCalled();
  const result = await handler('GET', `${prefix}/tickets?after=tkt_9001`, cookie);
  expect(result.body).toEqual({
    tickets: [{ ticket_id: 'tkt_9001', status: 'open' }],
    next_after: null,
  });
  expect(upstream.mock.calls.map(([url]) => href(url))).toEqual([
    'http://relay.local/ops/flags',
    'http://relay.local/workflows/wf_trustdesk_triage',
    'http://trustdesk.local/tickets?after=tkt_9001',
  ]);
  expect(upstream.mock.calls[0]?.[1]?.headers).toEqual(cookie);
  expect(upstream.mock.calls[2]?.[1]?.headers).toEqual({ authorization: 'Bearer service-test' });
});

it('REQ-548: a disabled flag or missing workflow access stops the bridge before reading tickets', async () => {
  const { handler, upstream } = fixture();
  upstream.mockResolvedValueOnce(Response.json({ ...flags, flags: [] }));
  expect(
    (await handler('GET', `${prefix}/tickets`, { authorization: 'Bearer caller' })).status,
  ).toBe(404);
  expect(upstream).toHaveBeenCalledTimes(1);
  upstream
    .mockResolvedValueOnce(Response.json(flags))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(
    (await handler('GET', `${prefix}/tickets`, { authorization: 'Bearer caller' })).status,
  ).toBe(403);
  expect(upstream).toHaveBeenCalledTimes(3);
});

it('REQ-548: eval reads the current report and handles a missing or invalid file', async () => {
  const { handler, readReport } = fixture();
  const headers = { authorization: 'Bearer caller' };
  const path = `${prefix}/eval`;
  expect((await handler('GET', path, headers)).body).toEqual({ report: null });
  readReport.mockResolvedValueOnce('{"passed":11}');
  expect((await handler('GET', path, headers)).body).toEqual({ report: { passed: 11 } });
  readReport.mockResolvedValueOnce('invalid JSON');
  expect((await handler('GET', path, headers)).status).toBe(503);
});

it('REQ-548: the bridge returns only the masked context fields the desk shows', async () => {
  const { handler } = fixture();
  const path = `${prefix}/tickets/tkt_9001/context`;
  const headers = { authorization: 'Bearer caller' };
  context = {
    ...masked,
    ticket: { ...masked.ticket, customer_id: 'cus_1', internal_note: 'refund abuse' },
    customer: { ...masked.customer, customer_id: 'cus_1', address: '1 Main St' },
    order: { ...masked.order, total_cents: 4999 },
    recent_orders: [{ ...masked.recent_orders[0], card_last4: '4242' }],
    history: [{ ...masked.history[0], body: 'raw ari@example.org' }],
    extra: true,
  };
  expect(await handler('GET', path, headers)).toEqual({ status: 200, body: masked });
  context = { ...masked, customer: { name: 'Ari' } };
  expect((await handler('GET', path, headers)).status).toBe(503);
  context = { ...masked, ticket: { ...masked.ticket, ticket_id: 'not-a-ticket' } };
  expect((await handler('GET', path, headers)).status).toBe(503);
});
