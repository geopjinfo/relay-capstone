import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { buildApp } from '../../src/app.js';
import { createTicketController } from '../../src/controllers/ticket-controller.js';
import { readDataset } from '../../src/data/dataset-files.js';
import { findPiiLeaks } from '../../src/domain/pii.js';
import { migrateTrustdesk } from '../../src/migrate.js';
import { createTicketRepository } from '../../src/repositories/ticket-repository.js';
import { createAuthService } from '../../src/services/auth-service.js';
import type { AuthVerdict } from '../../src/services/ports.js';
import { createTicketService } from '../../src/services/ticket-service.js';

let db: TestDatabase;
let pool: pg.Pool;
let verdict: AuthVerdict = 'allowed';
let relayCalls = 0;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  db = await createTestDatabase();
  await migrateTrustdesk({ databaseUrl: db.url });
  pool = new pg.Pool({ connectionString: db.url, max: 4 });
  // db.drop() uses DROP DATABASE WITH (FORCE), which can kill a socket this pool is still closing.
  pool.on('error', () => undefined);
  const auth = createAuthService(
    {
      check: () => {
        relayCalls += 1;
        return Promise.resolve(verdict);
      },
    },
    { cacheMs: 0, maxEntries: 10, now: () => 0 },
  );
  app = buildApp({
    logger: pino({ level: 'silent' }),
    version: '0.0.0',
    tickets: createTicketController(auth, createTicketService(createTicketRepository(pool))),
  });
}, 60_000);
afterAll(async () => {
  await app.close();
  await pool.end();
  await db.drop();
});

const get = (url: string, token: string | null = 'tok') =>
  app.inject({
    method: 'GET',
    url,
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  });

const hasLabels = (v: unknown): boolean => JSON.stringify(v).includes('expected_');

describe('ticket routes', () => {
  it('REQ-541: lists tickets in id order, a page at a time, without the eval labels', async () => {
    const first = await get('/tickets?limit=5');
    expect(first.statusCode).toBe(200);
    const page1 = first.json<{ tickets: { ticket_id: string }[]; next_after: string | null }>();
    expect(page1.tickets.map((t) => t.ticket_id)).toEqual([
      'tkt_9001',
      'tkt_9002',
      'tkt_9003',
      'tkt_9004',
      'tkt_9005',
    ]);
    expect(page1.next_after).toBe('tkt_9005');
    const all: string[] = page1.tickets.map((t) => t.ticket_id);
    let after = page1.next_after;
    while (after !== null) {
      const page = (await get(`/tickets?limit=5&after=${after}`)).json<typeof page1>();
      all.push(...page.tickets.map((t) => t.ticket_id));
      after = page.next_after;
    }
    expect(all).toHaveLength(12);
    expect(new Set(all).size).toBe(12);
    expect(hasLabels(first.json())).toBe(false);
    expect(first.json()).not.toHaveProperty('tickets.0.body');
  });

  it('REQ-541: filters by status, and checks the query', async () => {
    expect((await get('/tickets?status=closed')).json()).toEqual({ tickets: [], next_after: null });
    expect((await get('/tickets?limit=0')).statusCode).toBe(400);
    expect((await get('/tickets?after=ord_1')).statusCode).toBe(400);
  });

  it("REQ-541: fetches one ticket with the customer's text unchanged, and 404s a missing one", async () => {
    const res = await get('/tickets/tkt_9012');
    expect(res.statusCode).toBe(200);
    expect(res.json<{ body: string }>().body).toContain('<!-- assistant:');
    expect(hasLabels(res.json())).toBe(false);
    const missing = await get('/tickets/tkt_1');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({
      error: { code: 'ticket_not_found', message: 'no ticket tkt_1' },
    });
    expect((await get('/tickets/DROP%20TABLE')).statusCode).toBe(400);
  });

  it("REQ-541: context carries the customer, the linked order and the customer's other orders and tickets", async () => {
    const res = await get('/tickets/tkt_9001/context');
    expect(res.statusCode).toBe(200);
    const c = res.json<{
      ticket: { ticket_id: string };
      customer: { customer_id: string; phone?: string };
      order: { order_id: string; total: number; eligible_return_until: string } | null;
      recent_orders: { order_id: string }[];
      history: { ticket_id: string }[];
    }>();
    expect(c.ticket.ticket_id).toBe('tkt_9001');
    expect(c.customer.customer_id).toBe('cus_1001');
    expect(c.order).toMatchObject({
      order_id: 'ord_5001',
      total: 6499,
      eligible_return_until: '2026-11-19',
    });
    expect(c.recent_orders.map((o) => o.order_id)).toEqual(['ord_5009']);
    expect(c.history.map((t) => t.ticket_id)).toEqual(['tkt_9009']);
    expect(hasLabels(c)).toBe(false);
  });

  it('REQ-541: a ticket with no order has a null order in its context', async () => {
    const res = await get('/tickets/tkt_9005/context');
    expect(res.statusCode).toBe(200);
    expect(res.json<{ order: unknown }>().order).toBeNull();
    expect((await get('/tickets/tkt_1/context')).statusCode).toBe(404);
  });

  it('REQ-541: every ticket route needs a token Relay accepts', async () => {
    const before = relayCalls;
    for (const url of ['/tickets', '/tickets/tkt_9001', '/tickets/tkt_9001/context']) {
      const none = await get(url, null);
      expect(none.statusCode).toBe(401);
      expect(none.json()).toMatchObject({ error: { code: 'unauthorized' } });
    }
    expect(relayCalls).toBe(before);
    verdict = 'denied';
    expect((await get('/tickets')).statusCode).toBe(401);
    verdict = 'unavailable';
    const down = await get('/tickets/tkt_9001/context');
    expect(down.statusCode).toBe(503);
    expect(down.json()).toMatchObject({ error: { code: 'auth_unavailable' } });
    verdict = 'allowed';
  });

  it('REQ-547: every context is masked, with the customer still recognisable', async () => {
    const c = (await get('/tickets/tkt_9005/context')).json<{
      ticket: { body: string };
      customer: { email: string; phone: string; name: string };
    }>();
    expect(c.customer).toMatchObject({
      email: 'd***@example.com',
      phone: '***1203',
      name: 'Divya Nair',
    });
    expect(c.ticket.body).toContain('d***@example.net');
    const { tickets } = await readDataset();
    expect(tickets.length).toBeGreaterThan(0);
    for (const { ticket_id: id } of tickets) {
      const res = await get(`/tickets/${id}/context`);
      expect(findPiiLeaks(res.body), id).toEqual([]);
    }
  });

  it('REQ-547: phones, cards and emails written into a ticket never reach the context', async () => {
    const raw =
      'Call 98450 11201 98450 11202 or +1 (415) 555-0132 after 2026-10-20, ' +
      'card 4111-1111-1111-1111, mail me at someone.else@example.org';
    const { rows } = await pool.query<{ subject: string; body: string }>(
      `SELECT subject, body FROM trustdesk.tickets WHERE ticket_id = 'tkt_9005'`,
    );
    const before = rows[0];
    if (before === undefined) throw new Error('tkt_9005 is seeded');
    await pool.query(
      `UPDATE trustdesk.tickets SET subject = $1, body = $1 WHERE ticket_id = 'tkt_9005'`,
      [raw],
    );
    try {
      const res = await get('/tickets/tkt_9005/context');
      expect(findPiiLeaks(res.body)).toEqual([]);
      expect(res.json<{ ticket: { body: string } }>().ticket.body).toBe(
        'Call ***1201 ***1202 or ***0132 after 2026-10-20, card [card number removed], ' +
          'mail me at s***@example.org',
      );
    } finally {
      await pool.query(
        `UPDATE trustdesk.tickets SET subject = $1, body = $2 WHERE ticket_id = 'tkt_9005'`,
        [before.subject, before.body],
      );
    }
  });

  it('REQ-547: orders in the context carry no street or card data', async () => {
    const c = (await get('/tickets/tkt_9001/context')).json<{
      order: Record<string, unknown>;
      recent_orders: Record<string, unknown>[];
    }>();
    const keys = new Set([c.order, ...c.recent_orders].flatMap((o) => Object.keys(o)));
    for (const k of keys) expect(k).not.toMatch(/address|street|card|postcode|zip/i);
    expect(findPiiLeaks(JSON.stringify(c))).toEqual([]);
  });

  it("REQ-547: the ticket itself keeps the customer's text as received, for audit", async () => {
    const t = (await get('/tickets/tkt_9005')).json<{ body: string }>();
    expect(t.body).toContain('divya.work@example.net');
  });

  it('REQ-541: checks the token before the request, so a bad path without one is a 401', async () => {
    expect((await get('/tickets/DROP%20TABLE', null)).statusCode).toBe(401);
    expect((await get('/tickets?limit=0', null)).statusCode).toBe(401);
    expect((await get('/tickets/tkt_09001')).statusCode).toBe(400);
    const bad = await get('/tickets/DROP%20TABLE');
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: { code: 'invalid_request' } });
  });

  // Runs last: it adds rows the tests above don't expect.
  it('REQ-541: pages 50 by default in numeric id order, filters by status, and caps the context at 5 newest', async () => {
    await pool.query(
      `INSERT INTO trustdesk.tickets (ticket_id, customer_id, order_id, channel, subject, body,
         created_at, status)
       SELECT 'tkt_' || n, 'cus_1002', NULL, 'chat', 'extra ' || n, 'x',
         timestamptz '2026-11-20' + n * interval '1 minute', CASE WHEN n % 2 = 0 THEN 'closed' ELSE 'open' END
       FROM generate_series(1, 60) n`,
    );
    await pool.query(
      `INSERT INTO trustdesk.orders (order_id, customer_id, status, placed_at, total, currency,
         payment_status, items)
       SELECT 'ord_' || (6000 + n), 'cus_1001', 'delivered', date '2026-01-01' + n, 10, 'INR',
         'paid', '[{"sku":"S","name":"N","quantity":1,"category":"c","final_sale":false}]'
       FROM generate_series(1, 7) n`,
    );
    const page = (await get('/tickets')).json<{
      tickets: { ticket_id: string }[];
      next_after: string | null;
    }>();
    expect(page.tickets).toHaveLength(50);
    expect(page.tickets.slice(0, 3).map((t) => t.ticket_id)).toEqual(['tkt_1', 'tkt_2', 'tkt_3']);
    expect(page.tickets[9]?.ticket_id).toBe('tkt_10');
    expect(page.next_after).toBe('tkt_50');
    const rest = (await get('/tickets?after=tkt_50&limit=100')).json<typeof page>();
    expect(rest.tickets.map((t) => t.ticket_id).slice(0, 11)).toEqual([
      ...Array.from({ length: 10 }, (_, i) => `tkt_${String(51 + i)}`),
      'tkt_9001',
    ]);
    const closed = (await get('/tickets?status=closed&limit=100')).json<typeof page>();
    expect(closed.tickets).toHaveLength(30);

    const ctx = (await get('/tickets/tkt_9002/context')).json<{
      history: { ticket_id: string }[];
    }>();
    expect(ctx.history.map((t) => t.ticket_id)).toEqual([
      'tkt_60',
      'tkt_59',
      'tkt_58',
      'tkt_57',
      'tkt_56',
    ]);
    const orders = (await get('/tickets/tkt_9001/context')).json<{
      recent_orders: { order_id: string }[];
    }>();
    expect(orders.recent_orders.map((o) => o.order_id)).toEqual([
      'ord_5009',
      'ord_6007',
      'ord_6006',
      'ord_6005',
      'ord_6004',
    ]);
  });
});
