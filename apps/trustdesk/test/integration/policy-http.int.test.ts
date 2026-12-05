import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { buildApp } from '../../src/app.js';
import { createPolicyController } from '../../src/controllers/policy-controller.js';
import { readDataset } from '../../src/data/dataset-files.js';
import { returnWindow } from '../../src/domain/policy.js';
import { migrateTrustdesk } from '../../src/migrate.js';
import { createPolicyRepository } from '../../src/repositories/policy-repository.js';
import { createTicketRepository } from '../../src/repositories/ticket-repository.js';
import { createAuthService } from '../../src/services/auth-service.js';
import { createPolicyService } from '../../src/services/policy-service.js';

let db: TestDatabase;
let pool: pg.Pool;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  db = await createTestDatabase();
  await migrateTrustdesk({ databaseUrl: db.url });
  pool = new pg.Pool({ connectionString: db.url, max: 4 });
  // db.drop() uses DROP DATABASE WITH (FORCE), which can kill a socket this pool is still closing.
  pool.on('error', () => undefined);
  const auth = createAuthService(
    { check: () => Promise.resolve('allowed') },
    { cacheMs: 0, maxEntries: 10, now: () => 0 },
  );
  app = buildApp({
    logger: pino({ level: 'silent' }),
    version: '0.0.0',
    policy: createPolicyController(
      auth,
      createPolicyService(createTicketRepository(pool), createPolicyRepository(pool)),
    ),
  });
}, 60_000);
afterAll(async () => {
  await app.close();
  await pool.end();
  await db.drop();
});

const auth = { authorization: 'Bearer tok' };
const window = (ticketId: string) =>
  app.inject({ method: 'GET', url: `/policy/window?ticket_id=${ticketId}`, headers: auth });
const check = (payload: unknown, headers: Record<string, string> = auth) =>
  app.inject({
    method: 'POST',
    url: '/drafts/check',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: JSON.stringify(payload),
  });

interface WindowBody {
  eligible: boolean;
  reason: string;
  days_since_delivery: number | null;
  last_day: string | null;
  doc_id: string;
  order_id: string | null;
}

describe('policy window', () => {
  it('REQ-543: every rule cites a bundled document that still says what the rule says', async () => {
    const ds = await readDataset();
    const docs = new Map(ds.kb.map((d) => [d.doc_id, d.content.replace(/\s+/g, ' ')]));
    const { rows } = await pool.query<{
      rule_id: string;
      doc_id: string;
      quote: string;
      window_days: number | null;
    }>('SELECT rule_id, doc_id, quote, window_days FROM trustdesk.policy_rules');
    expect(rows.map((r) => r.rule_id).sort()).toEqual([
      'return-any',
      'return-digital',
      'return-final-sale',
      'return-gift-card',
      'return-software',
    ]);
    for (const r of rows) {
      expect(docs.get(r.doc_id), r.rule_id).toContain(r.quote);
      if (r.window_days !== null) expect(r.quote, r.rule_id).toContain(`${String(r.window_days)} `);
    }
  });

  it('REQ-543: day 30 after delivery is inside and day 31 outside, counted to the store-date of opening', async () => {
    await pool.query(
      `INSERT INTO trustdesk.tickets (ticket_id, customer_id, order_id, channel, subject, body,
         created_at, status)
       VALUES ('tkt_8030', 'cus_1001', 'ord_5001', 'email', 's', 'b', '2026-11-19T23:30:00+05:30', 'open'),
              ('tkt_8031', 'cus_1001', 'ord_5001', 'email', 's', 'b', '2026-11-20T00:30:00+05:30', 'open')`,
    );
    try {
      const in30 = (await window('tkt_8030')).json<WindowBody>();
      expect(in30).toMatchObject({
        eligible: true,
        reason: 'within_window',
        days_since_delivery: 30,
        last_day: '2026-11-19',
        doc_id: 'KB-REFUND-001',
      });
      expect((await window('tkt_8031')).json<WindowBody>()).toMatchObject({
        eligible: false,
        reason: 'outside_window',
        days_since_delivery: 31,
      });
    } finally {
      await pool.query(`DELETE FROM trustdesk.tickets WHERE ticket_id IN ('tkt_8030', 'tkt_8031')`);
    }
  });

  it("REQ-543: the computed last day matches every delivered order's eligible_return_until", async () => {
    const ds = await readDataset();
    const rules = await createPolicyRepository(pool).returnRules();
    for (const o of ds.orders) {
      if (o.delivered_at === null) continue;
      const w = returnWindow(o, o.delivered_at, rules);
      if (o.items.some((i) => i.final_sale)) {
        expect(w.reason, o.order_id).toBe('final_sale');
        expect(o.eligible_return_until, o.order_id).toBeNull();
      } else expect(w.last_day, o.order_id).toBe(o.eligible_return_until);
    }
  });

  it('REQ-543: every seeded ticket gets a 200 window answer that agrees with its order', async () => {
    const ds = await readDataset();
    for (const t of ds.tickets) {
      const order = ds.orders.find((o) => o.order_id === t.order_id);
      const res = await window(t.ticket_id);
      expect(res.statusCode, t.ticket_id).toBe(200);
      const w = res.json<WindowBody>();
      if (order === undefined) {
        expect(w).toMatchObject({ order_id: null, eligible: false, reason: 'no_order' });
        continue;
      }
      if (order.delivered_at === null) expect(w.reason, t.ticket_id).toBe('not_delivered');
      else expect(w.last_day, t.ticket_id).toBe(order.eligible_return_until);
    }
  });

  it('REQ-543: final sale is refused with its reason, and an unknown ticket is a 404', async () => {
    const ds = await readDataset();
    const t = ds.tickets.find((x) => x.order_id === 'ord_5004');
    if (t === undefined) throw new Error('a ticket on the final-sale order is seeded');
    expect((await window(t.ticket_id)).json<WindowBody>()).toMatchObject({
      eligible: false,
      reason: 'final_sale',
    });
    expect((await window('tkt_1')).statusCode).toBe(404);
    expect((await window('nope')).statusCode).toBe(400);
  });
});

describe('draft check', () => {
  it('REQ-543: a grounded draft citing a retrieved chunk passes', async () => {
    const res = await check({
      draft: 'You can return the speaker within 30 calendar days of delivery.',
      citations: ['KB-REFUND-001#1'],
      retrieved: ['KB-REFUND-001#1', 'KB-REFUND-001#2'],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ pass: true, issues: [] });
  });

  it('REQ-543: every failed check is a 200 with its issues, never a 4xx', async () => {
    const res = await check({
      draft: 'We will refund you within 60 days. We emailed divya.nair@example.com.',
      citations: ['KB-COUPON-001#1'],
      retrieved: ['KB-REFUND-001#1'],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      pass: false,
      issues: [
        { code: 'citation_not_retrieved', detail: 'KB-COUPON-001#1' },
        { code: 'ungrounded_number', detail: '60 days' },
        { code: 'pii_leak', detail: 'email' },
      ],
    });
    const uncited = await check({
      draft: 'A replacement is on its way.',
      citations: [],
      retrieved: [],
    });
    expect(uncited.json()).toMatchObject({
      pass: false,
      issues: [{ code: 'uncited_policy_claim' }],
    });
  });

  it('REQ-543: a whole-document citation is grounded by any of its chunks', async () => {
    const res = await check({
      draft: 'Tell us within 30 days and we can start a refund review.',
      citations: ['KB-REFUND-001'],
      retrieved: ['KB-REFUND-001#1', 'KB-REFUND-001#4'],
    });
    expect(res.json()).toEqual({ pass: true, issues: [] });
    const fake = await check({
      draft: 'We will refund you in full.',
      citations: ['KB-FAKE-999#1'],
      retrieved: ['KB-FAKE-999#1'],
    });
    expect(fake.json()).toEqual({
      pass: false,
      issues: [{ code: 'unknown_citation', detail: 'KB-FAKE-999#1' }],
    });
  });

  it('REQ-544: takes each list as the JSON text a Relay template renders, with the same limits', async () => {
    const res = await check({
      draft: 'You can return the speaker within 30 calendar days of delivery.',
      citations: '["KB-REFUND-001#1"]',
      retrieved: JSON.stringify(['KB-REFUND-001#1', 'KB-REFUND-001#2']),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ pass: true, issues: [] });
    const bad = ['not json', '{"a":1}', '[1]', '[""]', JSON.stringify(Array(51).fill('KB-A-001'))];
    for (const citations of bad)
      expect((await check({ draft: 'x', citations, retrieved: [] })).statusCode, citations).toBe(
        400,
      );
  });

  it('REQ-543: a malformed body is a 400 and no token is a 401', async () => {
    expect((await check({ draft: '', citations: [], retrieved: [] })).statusCode).toBe(400);
    expect((await check({ draft: 'x' })).statusCode).toBe(400);
    expect((await check({ draft: 'x', citations: [], retrieved: [] }, {})).statusCode).toBe(401);
  });
});
