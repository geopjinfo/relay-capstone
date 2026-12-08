import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { z } from 'zod';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const WF = 'wf_slow_fulfillment';
const OTHER = 'wf_expense_approval';
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
let off: ApiHarness;
beforeAll(async () => {
  [prod, graded, off] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
    // The input check (REQ-622) declares its own 422 on this route, so it is off here too: this
    // harness is production with nothing that changes the trigger's v1 document.
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_TRIGGER_IDEMPOTENCY: 'false',
        RELAY_WORKFLOW_USAGE: 'false',
      },
    }),
  ]);
  await Promise.all([prod.seed(), graded.seed(), off.seed()]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close(), off.close()]);
});

const Doc = z.looseObject({
  paths: z.record(
    z.string(),
    z.record(
      z.string(),
      z.looseObject({
        parameters: z.array(z.looseObject({ in: z.string(), name: z.string() })).optional(),
        responses: z.record(z.string(), z.unknown()),
        description: z.string().optional(),
      }),
    ),
  ),
});
async function triggerDoc(h: ApiHarness) {
  // Production puts /docs behind a credential (REQ-269), so ask with the demo token.
  const res = await h.app.inject({ method: 'GET', url: '/docs/json', headers: AUTH });
  const op = Doc.parse(JSON.parse(res.body)).paths['/workflows/{workflowId}/trigger']?.post;
  if (op === undefined) throw new Error('trigger route missing from the document');
  return op;
}

/** Resolves once some session waits on a row lock, or rejects after 5 s. */
async function someoneWaitsOnALock(h: ApiHarness): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const row = await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE wait_event_type = 'Lock'`.execute(h.db);
    if ((row.rows[0]?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no request waited on the held key');
}

const trigger = (h: ApiHarness, id: string, input: unknown, key?: string) =>
  h.app.inject({
    method: 'POST',
    url: `/workflows/${id}/trigger`,
    headers: key === undefined ? JSON_HEADERS : { ...JSON_HEADERS, 'idempotency-key': key },
    payload: JSON.stringify({ input }),
  });
const runIdOf = (body: string) => TriggerResponse.parse(JSON.parse(body)).run_id;

async function runCount(h: ApiHarness, workflowId: string): Promise<number> {
  const row = await h.db
    .selectFrom('runs')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('workflow_id', '=', workflowId)
    .executeTakeFirstOrThrow();
  return row.n;
}

describe('manual trigger Idempotency-Key', () => {
  it('REQ-229: the same key and body return the first run, marked as a replay, and start nothing new', async () => {
    const before = await runCount(prod, WF);
    const first = await trigger(
      prod,
      WF,
      { order_id: 'ord_1', customer_email: 'a@example.com' },
      'k-same-1',
    );
    expect(first.statusCode).toBe(202);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    // Key order in the body doesn't make it a different request.
    const again = await trigger(
      prod,
      WF,
      { customer_email: 'a@example.com', order_id: 'ord_1' },
      'k-same-1',
    );
    expect(again.statusCode).toBe(202);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(JSON.parse(again.body)).toEqual(JSON.parse(first.body));
    expect(await runCount(prod, WF)).toBe(before + 1);
  });

  it('REQ-229: the same key with a different body is a 422 idempotency_key_reused', async () => {
    expect((await trigger(prod, WF, { order_id: 'ord_2' }, 'k-diff')).statusCode).toBe(202);
    const res = await trigger(prod, WF, { order_id: 'ord_3' }, 'k-diff');
    expect(res.statusCode).toBe(422);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('idempotency_key_reused');
  });

  it('REQ-229: concurrent requests with one key start exactly one run', async () => {
    const before = await runCount(prod, WF);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => trigger(prod, WF, { order_id: 'ord_race' }, 'k-race')),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array(6).fill(202));
    expect(new Set(results.map((r) => runIdOf(r.body))).size).toBe(1);
    expect(results.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(5);
    expect(await runCount(prod, WF)).toBe(before + 1);
  });

  it('REQ-229: a key is scoped to its workflow, and no key means a new run each time', async () => {
    const a = await trigger(prod, WF, { order_id: 'ord_4' }, 'k-scope');
    const b = await trigger(prod, OTHER, { order_id: 'ord_4' }, 'k-scope');
    expect(runIdOf(a.body)).not.toBe(runIdOf(b.body));
    const n1 = await trigger(prod, WF, { order_id: 'ord_5' });
    const n2 = await trigger(prod, WF, { order_id: 'ord_5' });
    expect(runIdOf(n1.body)).not.toBe(runIdOf(n2.body));
  });

  it('REQ-229: a key older than 24 hours starts a new run', async () => {
    const first = runIdOf((await trigger(prod, WF, { order_id: 'ord_6' }, 'k-old')).body);
    await sql`UPDATE trigger_idempotency_keys SET created_at = now() - interval '25 hours'
              WHERE idempotency_key = 'k-old'`.execute(prod.db);
    const second = await trigger(prod, WF, { order_id: 'ord_6' }, 'k-old');
    expect(second.statusCode).toBe(202);
    expect(second.headers['idempotent-replayed']).toBeUndefined();
    expect(runIdOf(second.body)).not.toBe(first);
    // And the new run is the one the key replays from now on.
    const third = await trigger(prod, WF, { order_id: 'ord_6' }, 'k-old');
    expect(runIdOf(third.body)).toBe(runIdOf(second.body));
  });

  it('REQ-229: a refused trigger leaves the key free', async () => {
    const draft = {
      id: 'wf_idem_draft',
      name: 'Draft',
      trigger: { type: 'manual' },
      entry: 'a',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [{ id: 'a', type: 'delay', params: { seconds: 1 }, next: null }],
    };
    const created = await prod.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: JSON_HEADERS,
      payload: JSON.stringify(draft),
    });
    expect(created.statusCode).toBe(201);
    expect((await trigger(prod, draft.id, { x: 1 }, 'k-refused')).statusCode).toBe(409);
    const rows = await prod.db
      .selectFrom('trigger_idempotency_keys')
      .select('run_id')
      .where('idempotency_key', '=', 'k-refused')
      .execute();
    expect(rows).toEqual([]);
    // Once published, the same key starts the run it never got.
    expect(
      (
        await prod.app.inject({
          method: 'POST',
          url: `/workflows/${draft.id}/publish`,
          headers: AUTH,
        })
      ).statusCode,
    ).toBe(200);
    const res = await trigger(prod, draft.id, { x: 1 }, 'k-refused');
    expect(res.statusCode).toBe(202);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
  });

  it('REQ-229: a key that is too long, holds spaces or is not ASCII is a 400', async () => {
    for (const key of ['a b', 'k'.repeat(256), 'k1, k2', 'ключ']) {
      const res = await trigger(prod, WF, {}, key);
      expect(res.statusCode, key).toBe(400);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('invalid_request');
    }
  });

  it('REQ-469: a key in a verified-delivery namespace is a 400, so a caller cannot pre-claim a vendor event', async () => {
    for (const key of ['stripe:id:evt_42', 'github:x', 'webhook-id:msg_1', 'email:postmark:abc']) {
      const res = await trigger(prod, WF, {}, key);
      expect(res.statusCode, key).toBe(400);
      const body = ErrorBody.parse(JSON.parse(res.body));
      expect(body.error.code).toBe('invalid_request');
      expect(body.error.message, key).toContain(key.slice(0, key.indexOf(':') + 1));
    }
    // Prefixes match exactly, so a key that only looks alike is still the caller's own.
    const ok = await trigger(prod, WF, {}, 'Stripe:id:evt_42');
    expect(ok.statusCode).toBe(202);
  });

  it('REQ-229: /hooks never reads Idempotency-Key, and graded ignores it on the manual trigger', async () => {
    const hook = () =>
      prod.app.inject({
        method: 'POST',
        url: `/hooks/${OTHER}`,
        headers: {
          'content-type': 'application/json',
          'x-relay-secret': 'whsec_expense_774',
          'idempotency-key': 'k-hook',
        },
        payload: JSON.stringify({
          employee_email: 'e@example.com',
          amount_usd: 5,
          description: 'x',
        }),
      });
    const h1 = await hook();
    const h2 = await hook();
    expect([h1.statusCode, h2.statusCode]).toEqual([202, 202]);
    expect(runIdOf(h1.body)).not.toBe(runIdOf(h2.body));

    const g1 = await trigger(graded, WF, { order_id: 'ord_7' }, 'k-graded');
    const g2 = await trigger(graded, WF, { order_id: 'ord_7' }, 'k-graded');
    expect(runIdOf(g1.body)).not.toBe(runIdOf(g2.body));
    expect(g2.headers['idempotent-replayed']).toBeUndefined();
    // A malformed key is ignored too: graded behaves as v1 did.
    expect((await trigger(graded, WF, {}, 'a b')).statusCode).toBe(202);
  });

  it('REQ-229: a request waiting on a key whose holder rolls back starts its own run', async () => {
    const key = 'k-wait';
    const before = await runCount(prod, WF);
    let waiting: Promise<Awaited<ReturnType<typeof trigger>>> | undefined;
    // The held insert stands in for a first request that claimed the key, then rolled back.
    await prod.db
      .transaction()
      .execute(async (trx) => {
        await sql`INSERT INTO trigger_idempotency_keys
                    (workspace_id, workflow_id, idempotency_key, request_sha256, run_id)
                  SELECT workspace_id, id, ${key}, decode(repeat('00', 32), 'hex'), 'run_ghost'
                  FROM workflows WHERE id = ${WF}`.execute(trx);
        waiting = trigger(prod, WF, { order_id: 'ord_wait' }, key);
        await someoneWaitsOnALock(prod);
        throw new Error('roll back');
      })
      .catch((e: unknown) => {
        if (!(e instanceof Error) || e.message !== 'roll back') throw e;
      });
    if (waiting === undefined) throw new Error('the waiting request never started');
    const res = await waiting;
    expect(res.statusCode).toBe(202);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(await runCount(prod, WF)).toBe(before + 1);
  });

  it('REQ-229: two requests at once with one key and different bodies give one 202 and one 422', async () => {
    const before = await runCount(prod, WF);
    const results = await Promise.all([
      trigger(prod, WF, { order_id: 'ord_a' }, 'k-race-diff'),
      trigger(prod, WF, { order_id: 'ord_b' }, 'k-race-diff'),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([202, 422]);
    expect(await runCount(prod, WF)).toBe(before + 1);
  });

  it('REQ-229: production with RELAY_TRIGGER_IDEMPOTENCY=false ignores the header', async () => {
    const a = await trigger(off, WF, { order_id: 'ord_off' }, 'k-off');
    const b = await trigger(off, WF, { order_id: 'ord_off' }, 'k-off');
    expect([a.statusCode, b.statusCode]).toEqual([202, 202]);
    expect(runIdOf(a.body)).not.toBe(runIdOf(b.body));
    expect((await trigger(off, WF, {}, 'a b')).statusCode).toBe(202);
  });

  it('REQ-229: the production document declares the header and the 422; graded and flag-off keep v1', async () => {
    const on = await triggerDoc(prod);
    expect(on.parameters?.find((p) => p.in === 'header')?.name).toBe('idempotency-key');
    expect(on.responses['422']).toBeDefined();
    expect(on.description).toContain('Idempotent-Replayed');
    for (const h of [graded, off]) {
      const v1 = await triggerDoc(h);
      expect(v1.parameters?.some((p) => p.in === 'header') ?? false).toBe(false);
      expect(v1.responses['422']).toBeUndefined();
    }
  });
});
