import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { buildApp } from '../../src/app.js';
import { createToolController } from '../../src/controllers/tool-controller.js';
import { migrateTrustdesk } from '../../src/migrate.js';
import { createToolRepository } from '../../src/repositories/tool-repository.js';
import { createToolAuthService } from '../../src/services/tool-auth-service.js';
import { createToolService } from '../../src/services/tool-service.js';

// The refund review tool over HTTP (REQ-545): the mock world's order contract, behind the gated
// node's credential.

const TOOL_TOKEN = 'tool-token-'.padEnd(40, 'x');

let db: TestDatabase;
let pool: TestDatabase['pool'];
let app: ReturnType<typeof buildApp>;
let closed: ReturnType<typeof buildApp>;

const build = (token: string | null) =>
  buildApp({
    logger: pino({ level: 'silent' }),
    version: '0.0.0',
    tools: createToolController(
      createToolAuthService(token),
      createToolService(createToolRepository(pool)),
    ),
  });

beforeAll(async () => {
  db = await createTestDatabase();
  await migrateTrustdesk({ databaseUrl: db.url });
  // The harness pool, so a socket its DROP ... WITH (FORCE) kills mid-close can't go uncaught (D-1551).
  pool = db.pool;
  app = build(TOOL_TOKEN);
  closed = build(null);
}, 60_000);
afterAll(async () => {
  await app.close();
  await closed.close();
  await db.drop();
});

let keys = 0;
const newKey = (): string => {
  keys += 1;
  return `run_tool:${String(keys)}`;
};

const refund = (
  orderId: string,
  opts: { key?: string | null; auth?: string | null; body?: unknown; on?: typeof app } = {},
) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const auth = opts.auth === undefined ? `Bearer ${TOOL_TOKEN}` : opts.auth;
  if (auth !== null) headers['authorization'] = auth;
  const key = opts.key === undefined ? newKey() : opts.key;
  if (key !== null) headers['idempotency-key'] = key;
  return (opts.on ?? app).inject({
    method: 'POST',
    url: `/orders/${orderId}/refund`,
    headers,
    payload: JSON.stringify(opts.body ?? {}),
  });
};

interface LedgerRow {
  readonly tool_name: string;
  readonly order_id: string;
  readonly amount: string;
  readonly currency: string;
  readonly request_key: string;
}

const ledger = async (orderId: string): Promise<LedgerRow[]> =>
  (
    await pool.query<LedgerRow>(
      `SELECT tool_name, order_id, amount::text AS amount, currency, request_key
       FROM trustdesk.tool_calls WHERE order_id = $1 ORDER BY call_id`,
      [orderId],
    )
  ).rows;

describe('refund review tool', () => {
  it('REQ-545: opens one review for the order total and writes it to the ledger', async () => {
    const key = newKey();
    const res = await refund('ord_5001', { key });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['x-mockworld-replayed']).toBeUndefined();
    const body = res.json<Record<string, unknown>>();
    expect(body).toMatchObject({
      status: 'review_opened',
      order_id: 'ord_5001',
      amount: 6499,
      currency: 'INR',
    });
    expect(body['reference_id']).toMatch(/^rrv_[1-9]\d*$/);
    expect(await ledger('ord_5001')).toEqual([
      {
        tool_name: 'start_refund_review',
        order_id: 'ord_5001',
        amount: '6499.00',
        currency: 'INR',
        request_key: key,
      },
    ]);
  });

  it('REQ-545: a retry with the same key answers the stored review as a replay and writes nothing', async () => {
    const key = newKey();
    const first = await refund('ord_5002', { key });
    expect(first.statusCode, first.body).toBe(200);
    const again = await refund('ord_5002', { key });
    expect(again.statusCode).toBe(200);
    expect(again.headers['x-mockworld-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());
    expect(await ledger('ord_5002')).toHaveLength(1);
  });

  it('REQ-545: parallel calls with one key open one review', async () => {
    const key = newKey();
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => refund('ord_5003', { key })));
    expect(all.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(all.map((r) => JSON.stringify(r.json()))).size).toBe(1);
    expect(all.filter((r) => r.headers['x-mockworld-replayed'] === undefined)).toHaveLength(1);
    expect(await ledger('ord_5003')).toHaveLength(1);
  });

  it('REQ-545: the same key on another order is 409 idempotency_key_reused', async () => {
    const key = newKey();
    expect((await refund('ord_5004', { key })).statusCode).toBe(200);
    const res = await refund('ord_5005', { key });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'idempotency_key_reused' } });
    expect(await ledger('ord_5005')).toEqual([]);
  });

  it('REQ-545: a call with a new key on an order with an open review answers that review and writes nothing', async () => {
    const first = await refund('ord_5006');
    expect(first.statusCode).toBe(200);
    const again = await refund('ord_5006');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(await ledger('ord_5006')).toHaveLength(1);
  });

  it('REQ-545: parallel calls with different keys on one order open one review', async () => {
    const all = await Promise.all([1, 2, 3, 4].map(() => refund('ord_5009')));
    expect(all.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
    expect(new Set(all.map((r) => JSON.stringify(r.json()))).size).toBe(1);
    expect(await ledger('ord_5009')).toHaveLength(1);
  });

  it('REQ-545: an unknown order is 404 order_not_found', async () => {
    const res = await refund('ord_99999');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'order_not_found' } });
    expect(await ledger('ord_99999')).toEqual([]);
  });

  it('REQ-545: an amount, a missing key or a malformed order id is 400', async () => {
    const amount = await refund('ord_5007', { body: { amount_usd: 10 } });
    expect(amount.statusCode).toBe(400);
    expect(amount.json()).toMatchObject({ error: { code: 'invalid_request' } });
    expect((await refund('ord_5007', { key: null })).statusCode).toBe(400);
    expect((await refund('ord_0507')).statusCode).toBe(400);
    expect(await ledger('ord_5007')).toEqual([]);
  });

  it('REQ-545: a replacement is not offered', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/orders/ord_5007/replacement',
      headers: {
        authorization: `Bearer ${TOOL_TOKEN}`,
        'idempotency-key': newKey(),
        'content-type': 'application/json',
      },
      payload: '{}',
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('the gated node credential', () => {
  it('REQ-545: no credential, a wrong one or a Relay bearer token is 403 and touches nothing', async () => {
    for (const auth of [null, 'Bearer relay-api-token', `Bearer ${TOOL_TOKEN}x`, TOOL_TOKEN]) {
      const res = await refund('ord_5008', { auth });
      expect(res.statusCode, String(auth)).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: 'tool_forbidden' } });
    }
    expect(await ledger('ord_5008')).toEqual([]);
  });

  it('REQ-545: the credential is checked before the request is validated', async () => {
    const res = await refund('not-an-order', { auth: null, key: null, body: { amount_usd: 1 } });
    expect(res.statusCode).toBe(403);
  });

  it('REQ-545: with no tool token configured every call is 403', async () => {
    const res = await refund('ord_5008', { on: closed });
    expect(res.statusCode).toBe(403);
    expect(await ledger('ord_5008')).toEqual([]);
  });
});
