import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { buildApp } from '../../src/app.js';
import { createDeskController } from '../../src/controllers/desk-controller.js';
import { migrateTrustdesk } from '../../src/migrate.js';
import { createDeskRepository } from '../../src/repositories/desk-repository.js';
import { createAuthService } from '../../src/services/auth-service.js';
import { createDeskService } from '../../src/services/desk-service.js';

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
    { check: (token) => Promise.resolve(token === 'tok' ? 'allowed' : 'denied') },
    { cacheMs: 0, maxEntries: 10, now: () => 0 },
  );
  app = buildApp({
    logger: pino({ level: 'silent' }),
    version: '0.0.0',
    desk: createDeskController(auth, createDeskService(createDeskRepository(pool))),
  });
}, 60_000);
afterAll(async () => {
  await app.close();
  await pool.end();
  await db.drop();
});

let keys = 0;
const newKey = (): string => {
  keys += 1;
  return `run_test:${String(keys)}`;
};

const post = (url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url,
    headers: {
      authorization: 'Bearer tok',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

interface Draft {
  draft_id: string;
  ticket_id: string;
  status: 'pending' | 'sent';
  text: string;
  citations: string[];
  created_at: string;
  sent_at: string | null;
}

const DRAFT = {
  text: 'You can return the speaker within 30 calendar days of delivery.',
  citations: ['KB-REFUND-001#1'],
};

const count = async (table: string): Promise<number> => {
  const r = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM trustdesk.${table}`);
  return Number(r.rows[0]?.n);
};

describe('reply drafts', () => {
  it('REQ-544: stores a pending draft, and a retry with the same key stores nothing', async () => {
    const key = newKey();
    const before = await count('reply_drafts');
    const res = await post('/tickets/tkt_9001/drafts', DRAFT, { 'idempotency-key': key });
    expect(res.statusCode, res.body).toBe(200);
    const draft = res.json<Draft>();
    expect(draft).toMatchObject({
      ticket_id: 'tkt_9001',
      status: 'pending',
      ...DRAFT,
      sent_at: null,
    });
    expect(draft.draft_id).toMatch(/^drf_[1-9]\d*$/);
    const again = await post('/tickets/tkt_9001/drafts', DRAFT, { 'idempotency-key': key });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(draft);
    expect(await count('reply_drafts')).toBe(before + 1);
  });

  it('REQ-544: two calls racing with one key store one draft and both get it', async () => {
    const key = newKey();
    const before = await count('reply_drafts');
    const [a, b] = await Promise.all([
      post('/tickets/tkt_9002/drafts', DRAFT, { 'idempotency-key': key }),
      post('/tickets/tkt_9002/drafts', DRAFT, { 'idempotency-key': key }),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(a.json()).toEqual(b.json());
    expect(await count('reply_drafts')).toBe(before + 1);
  });

  it('REQ-544: takes citations as JSON text, as a Relay template renders a list', async () => {
    const res = await post(
      '/tickets/tkt_9002/drafts',
      { text: DRAFT.text, citations: JSON.stringify(DRAFT.citations) },
      { 'idempotency-key': newKey() },
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<Draft>().citations).toEqual(DRAFT.citations);
  });

  it('REQ-544: the draft store holds JSON-text citations to the same limits as a list', async () => {
    const key = { 'idempotency-key': newKey() };
    for (const citations of ['not json', '[1]', JSON.stringify(Array(51).fill('KB-A-001'))])
      expect(
        (await post('/tickets/tkt_9002/drafts', { text: DRAFT.text, citations }, key)).statusCode,
        citations,
      ).toBe(400);
  });

  it('REQ-544: the same key with a different draft is a 409 and changes nothing', async () => {
    const key = newKey();
    await post('/tickets/tkt_9001/drafts', DRAFT, { 'idempotency-key': key });
    const before = await count('reply_drafts');
    for (const [url, body] of [
      ['/tickets/tkt_9001/drafts', { ...DRAFT, text: 'Something else.' }],
      ['/tickets/tkt_9001/drafts', { ...DRAFT, citations: [] }],
      ['/tickets/tkt_9002/drafts', DRAFT],
    ] as const) {
      const res = await post(url, body, { 'idempotency-key': key });
      expect(res.statusCode, url).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'idempotency_key_reused' } });
    }
    expect(await count('reply_drafts')).toBe(before);
  });

  it('REQ-544: needs an idempotency key, a known ticket and a well-formed body', async () => {
    expect((await post('/tickets/tkt_9001/drafts', DRAFT)).statusCode).toBe(400);
    const long = { 'idempotency-key': 'k'.repeat(201) };
    expect((await post('/tickets/tkt_9001/drafts', DRAFT, long)).statusCode).toBe(400);
    const key = { 'idempotency-key': newKey() };
    const missing = await post('/tickets/tkt_1/drafts', DRAFT, key);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'ticket_not_found' } });
    expect((await post('/tickets/nope/drafts', DRAFT, key)).statusCode).toBe(400);
    expect((await post('/tickets/tkt_9001/drafts', { ...DRAFT, text: '' }, key)).statusCode).toBe(
      400,
    );
    expect(
      (await post('/tickets/tkt_9001/drafts', { ...DRAFT, citations: 'x' }, key)).statusCode,
    ).toBe(400);
  });

  it('REQ-544: send marks a draft sent once; a second send answers it unchanged', async () => {
    const stored = (
      await post('/tickets/tkt_9003/drafts', DRAFT, { 'idempotency-key': newKey() })
    ).json<Draft>();
    const sent = await post(`/drafts/${stored.draft_id}/send`);
    expect(sent.statusCode, sent.body).toBe(200);
    const body = sent.json<Draft>();
    expect(body).toMatchObject({ draft_id: stored.draft_id, status: 'sent' });
    expect(body.sent_at).not.toBeNull();
    const again = await post(`/drafts/${stored.draft_id}/send`);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(body);
  });

  it('REQ-544: sending an unknown or malformed draft id is a 404 or 400', async () => {
    const missing = await post('/drafts/drf_999999/send');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'draft_not_found' } });
    expect((await post('/drafts/drf_0/send')).statusCode).toBe(400);
  });
});

describe('escalations', () => {
  it('REQ-544: records a reason and note once per idempotency key', async () => {
    const key = newKey();
    const before = await count('escalations');
    const body = { reason: 'check_failed', note: 'ungrounded_number: 60 days' };
    const res = await post('/tickets/tkt_9004/escalations', body, { 'idempotency-key': key });
    expect(res.statusCode, res.body).toBe(200);
    const esc = res.json<{ escalation_id: string; created_at: string }>();
    expect(esc).toMatchObject({ ticket_id: 'tkt_9004', ...body });
    expect(esc.escalation_id).toMatch(/^esc_[1-9]\d*$/);
    const again = await post('/tickets/tkt_9004/escalations', body, { 'idempotency-key': key });
    expect(again.json()).toEqual(esc);
    const other = await post(
      '/tickets/tkt_9004/escalations',
      { reason: 'low_confidence' },
      { 'idempotency-key': key },
    );
    expect(other.statusCode).toBe(409);
    expect(await count('escalations')).toBe(before + 1);
  });

  it('REQ-544: the note is optional, the reason is one of three, the ticket must exist', async () => {
    const res = await post(
      '/tickets/tkt_9005/escalations',
      { reason: 'low_confidence' },
      { 'idempotency-key': newKey() },
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ reason: 'low_confidence', note: null });
    const key = { 'idempotency-key': newKey() };
    expect((await post('/tickets/tkt_9005/escalations', { reason: 'bored' }, key)).statusCode).toBe(
      400,
    );
    expect(
      (await post('/tickets/tkt_1/escalations', { reason: 'model_escalated' }, key)).statusCode,
    ).toBe(404);
    expect(
      (await post('/tickets/tkt_9005/escalations', { reason: 'model_escalated' })).statusCode,
    ).toBe(400);
  });

  it('REQ-544: an empty or null note is no note, so a templated note never fails the step', async () => {
    for (const note of ['', null]) {
      const res = await post(
        '/tickets/tkt_9005/escalations',
        { reason: 'check_failed', note },
        { 'idempotency-key': newKey() },
      );
      expect(res.statusCode, String(note)).toBe(200);
      expect(res.json()).toMatchObject({ note: null });
    }
  });

  it('REQ-544: racing escalations on one key write one row; a different ticket or note is a 409', async () => {
    const key = newKey();
    const before = await count('escalations');
    const body = { reason: 'model_escalated', note: 'legal threat' };
    const [a, b] = await Promise.all([
      post('/tickets/tkt_9003/escalations', body, { 'idempotency-key': key }),
      post('/tickets/tkt_9003/escalations', body, { 'idempotency-key': key }),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(a.json()).toEqual(b.json());
    for (const [url, other] of [
      ['/tickets/tkt_9002/escalations', body],
      ['/tickets/tkt_9003/escalations', { ...body, note: 'other' }],
    ] as const)
      expect((await post(url, other, { 'idempotency-key': key })).statusCode, url).toBe(409);
    expect(await count('escalations')).toBe(before + 1);
  });

  it('REQ-544: U+0000, which Postgres text refuses, is a 400 and not a 500', async () => {
    const key = { 'idempotency-key': newKey() };
    for (const [url, body] of [
      ['/tickets/tkt_9001/drafts', { text: 'a\u0000b', citations: [] }],
      ['/tickets/tkt_9001/drafts', { text: 'ab', citations: ['KB-A\u0000'] }],
      ['/tickets/tkt_9001/escalations', { reason: 'check_failed', note: 'a\u0000' }],
    ] as const)
      expect((await post(url, body, key)).statusCode, url).toBe(400);
  });

  it('REQ-544: every desk route takes a bearer token', async () => {
    for (const url of [
      '/tickets/tkt_9001/drafts',
      '/drafts/drf_1/send',
      '/tickets/tkt_9001/escalations',
    ]) {
      const res = await post(url, {}, { authorization: 'Bearer wrong', 'idempotency-key': 'k' });
      expect(res.statusCode, url).toBe(401);
    }
  });
});
