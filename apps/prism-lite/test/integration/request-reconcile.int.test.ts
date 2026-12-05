import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createKeyRepository } from '../../src/repositories/key-repository.js';
import {
  createMeterRepository,
  type MeterRepository,
} from '../../src/repositories/meter-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import { createGatewayService, type ChatRequest } from '../../src/services/gateway-service.js';
import type { Upstream, UpstreamResult } from '../../src/services/ports.js';
import { createPrismDb, usage, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;
let meter: MeterRepository;

beforeAll(async () => {
  db = await createPrismDb();
  meter = createMeterRepository(db.wide);
}, 60_000);
afterAll(async () => {
  await db.drop();
});

const ok = (prompt: number, completion: number): UpstreamResult => ({
  kind: 'ok',
  body: { choices: [{ index: 0, message: { role: 'assistant', content: 'x' } }] },
  usage: { prompt, completion },
});

type Step = UpstreamResult | 'expire-then-ok';

/** Plays the script in order; `expire-then-ok` lets the sweeper take the hold mid-call first. */
function scripted(script: readonly Step[]): Upstream {
  let i = 0;
  return {
    async call() {
      const step = script[i++] ?? ok(10, 5);
      if (step !== 'expire-then-ok') return step;
      await db.wide.query(
        "UPDATE prism.reservations SET expires_at = now() - interval '1 second' WHERE status = 'held'",
      );
      expect(await meter.sweep(10)).toBe(1);
      return ok(10, 5);
    },
  };
}

function gatewayFor(upstream: Upstream) {
  return createGatewayService(
    { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 64, holdGraceMs: 30_000 },
    {
      keys: createKeyRepository(db.wide),
      meter,
      upstream,
      requests: createRequestRepository(db.wide),
      log: { info: () => undefined, warn: () => undefined },
      newId: randomUUID,
      now: () => performance.now(),
    },
  );
}

const call = (key: string, maxTokens = 64): ChatRequest => ({
  apiKey: key,
  model: 'fast',
  messages: [{ content: 'reconcile me' }],
  maxTokens,
  body: { messages: [{ role: 'user', content: 'reconcile me' }], temperature: 0 },
  deadlineMs: undefined,
  idempotencyKey: undefined,
  traceId: undefined,
  otelTraceId: undefined,
});

async function totals(keyId: string) {
  const res = await db.pool.query<{ charged: string; cost: string; statuses: string[] }>(
    `SELECT coalesce(sum(charged_micros) FILTER (WHERE charge_status = 'settled'), 0)::text AS charged,
            coalesce(sum(cost_micros), 0)::text AS cost,
            array_agg(DISTINCT charge_status ORDER BY charge_status) AS statuses
     FROM prism.requests WHERE key_id = $1`,
    [keyId],
  );
  const r = res.rows[0];
  if (r === undefined) throw new Error('no totals');
  return { charged: BigInt(r.charged), cost: BigInt(r.cost), statuses: r.statuses };
}

describe('request log reconciles with the ledger (REQ-529)', () => {
  it('REQ-529: the settled charges in the log sum to the key spend, a late settle and an over-hold provider included', async () => {
    const key = 'pk_reconcile_' + 'r'.repeat(32);
    const { id } = await db.seedKey(key, { monthlyBudgetMicros: 100_000_000n });
    const gateway = gatewayFor(
      scripted([
        ok(10, 5),
        // Far more tokens than max_tokens: the cost passes the hold, and the meter caps it.
        ok(10, 500_000),
        'expire-then-ok',
        { kind: 'failed', failure: 'unavailable', status: 503, message: 'down' },
        ok(20, 10),
        ok(30, 15),
      ]),
    );
    for (let i = 0; i < 5; i++) expect((await gateway.chat(call(key))).status).toBe(200);
    // Settles run in parallel against the same usage row.
    const replies = await Promise.all(Array.from({ length: 20 }, () => gateway.chat(call(key))));
    expect(replies.every((r) => r.status === 200)).toBe(true);

    const spent = (await usage(db.pool, id))?.spent;
    const t = await totals(id);
    expect(t.charged).toBe(spent);
    expect(t.statuses).toEqual(['expired', 'settled']);
    // The true costs are kept too, and they don't reconcile: that's what charged_micros is for.
    expect(t.cost).toBeGreaterThan(t.charged);
  });
});
