import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { buildApp } from '../../src/app.js';
import { createTicketController } from '../../src/controllers/ticket-controller.js';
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
    for (let n = 1; n <= 12; n += 1) {
      const id = `tkt_90${String(n).padStart(2, '0')}`;
      const res = await get(`/tickets/${id}/context`);
      expect(findPiiLeaks(res.body), id).toEqual([]);
    }
  });

  it("REQ-547: the ticket itself keeps the customer's text as received, for audit", async () => {
    const t = (await get('/tickets/tkt_9005')).json<{ body: string }>();
    expect(t.body).toContain('divya.work@example.net');
  });
});
