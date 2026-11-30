import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let prodOff: ApiHarness;
beforeAll(async () => {
  [prod, prodOff] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_WORKFLOW_USAGE: 'false' } }),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), prodOff.close()]);
});

const usage = {
  when_to_use: 'An order question from chat.',
  input_schema: {
    type: 'object',
    required: ['order_id'],
    properties: { order_id: { type: 'string', minLength: 5 }, text: { type: 'string' } },
    additionalProperties: false,
  },
};

function flow(id: string, trigger: Record<string, unknown>, withUsage = true) {
  return {
    id,
    name: id,
    ...(withUsage ? { usage } : {}),
    trigger,
    entry: 'say',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
  };
}

const post = (h: ApiHarness, url: string, payload: unknown, headers: Record<string, string> = {}) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: { ...JSON_HEADERS, ...headers },
    payload: JSON.stringify(payload),
  });

async function publish(h: ApiHarness, def: Record<string, unknown>) {
  expect((await post(h, '/workflows', def)).statusCode).toBe(201);
  expect(
    (
      await h.app.inject({
        method: 'POST',
        url: `/workflows/${String(def['id'])}/publish`,
        headers: AUTH,
      })
    ).statusCode,
  ).toBe(200);
}

async function runCount(h: ApiHarness, workflowId: string): Promise<number> {
  const res = await sql<{
    n: string;
  }>`SELECT count(*) AS n FROM runs WHERE workflow_id = ${workflowId}`.execute(h.db);
  return Number(res.rows[0]?.n ?? 0);
}

describe('trigger input check (REQ-622)', () => {
  beforeAll(async () => {
    await publish(prod, flow('wf_in_manual', { type: 'manual' }));
    await publish(prod, flow('wf_in_hook', { type: 'webhook', secret: 'hook-secret-in' }));
    await publish(prod, flow('wf_in_plain', { type: 'manual' }, false));
  });

  it('REQ-622: a manual trigger whose input misses a required field is 422 input_invalid and starts nothing', async () => {
    const res = await post(prod, '/workflows/wf_in_manual/trigger', { input: { text: 'hi' } });
    expect(res.statusCode).toBe(422);
    const body = ErrorBody.parse(JSON.parse(res.body));
    expect(body.error.code).toBe('input_invalid');
    expect(body.error.details).toEqual([
      {
        code: 'input_invalid',
        path: 'trigger.body.order_id',
        message: "must have required property 'order_id'",
      },
    ]);
    expect(await runCount(prod, 'wf_in_manual')).toBe(0);
  });

  it('REQ-622: a matching manual input starts a run as before', async () => {
    const res = await post(prod, '/workflows/wf_in_manual/trigger', {
      input: { order_id: 'ord_7' },
    });
    expect(res.statusCode).toBe(202);
    TriggerResponse.parse(JSON.parse(res.body));
  });

  it('REQ-622: /hooks checks the body too, after the secret', async () => {
    const hook = (body: unknown, secret = 'hook-secret-in') =>
      prod.app.inject({
        method: 'POST',
        url: '/hooks/wf_in_hook',
        headers: { 'content-type': 'application/json', 'x-relay-secret': secret },
        payload: JSON.stringify(body),
      });
    // A wrong secret is still 403 first, so the schema says nothing to an unauthenticated caller.
    expect((await hook({ order_id: 42 }, 'wrong')).statusCode).toBe(403);
    const bad = await hook({ order_id: 42, extra: 1 });
    expect(bad.statusCode).toBe(422);
    expect(ErrorBody.parse(JSON.parse(bad.body)).error.details?.map((d) => d.path)).toEqual([
      'trigger.body.extra',
      'trigger.body.order_id',
    ]);
    expect((await hook({ order_id: 'ord_1' })).statusCode).toBe(202);
  });

  it('REQ-622: a refused body leaves its Idempotency-Key unclaimed', async () => {
    const key = { 'idempotency-key': 'in-check-key-1' };
    expect(
      (await post(prod, '/workflows/wf_in_manual/trigger', { input: {} }, key)).statusCode,
    ).toBe(422);
    expect(
      (await post(prod, '/workflows/wf_in_manual/trigger', { input: { order_id: 'ord_9' } }, key))
        .statusCode,
    ).toBe(202);
  });

  it('REQ-622: a workflow without input_schema takes any object, as in v1', async () => {
    expect(
      (await post(prod, '/workflows/wf_in_plain/trigger', { input: { anything: [1, 2] } }))
        .statusCode,
    ).toBe(202);
  });

  it('REQ-622: with RELAY_WORKFLOW_USAGE off nothing is checked', async () => {
    await publish(prodOff, flow('wf_in_off', { type: 'manual' }, false));
    expect(
      (await post(prodOff, '/workflows/wf_in_off/trigger', { input: { order_id: 1 } })).statusCode,
    ).toBe(202);
  });
});
