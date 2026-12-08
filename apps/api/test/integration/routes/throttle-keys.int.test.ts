import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-266 (D-1697): `trigger.throttle` publishes only with RELAY_THROTTLE_KEYS, and a run's job
// carries the throttle read from its input once; the run needs a throttle-counting worker.
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let on: ApiHarness;
let keysOnly: ApiHarness;
let graded: ApiHarness;
let holding: ApiHarness;
beforeAll(async () => {
  [on, keysOnly, graded, holding] = await Promise.all([
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_CONCURRENCY_KEYS: 'true',
        RELAY_THROTTLE_KEYS: 'true',
      },
    }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_CONCURRENCY_KEYS: 'true' } }),
    startApi(),
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_CONCURRENCY_KEYS: 'true',
        RELAY_THROTTLE_KEYS: 'true',
        RELAY_INTAKE_HOLD: 'true',
      },
    }),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), keysOnly.close(), graded.close(), holding.close()]);
});

function def(id: string, trigger: Record<string, unknown>): Record<string, unknown> {
  return {
    id,
    name: `Throttle ${id}`,
    trigger: { type: 'manual', ...trigger },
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

const send = (h: ApiHarness, url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function publish(h: ApiHarness, id: string, trigger: Record<string, unknown>) {
  expect((await send(h, '/workflows', def(id, trigger))).statusCode).toBe(201);
  return send(h, `/workflows/${id}/publish`);
}

async function jobOf(h: ApiHarness, workflowId: string, input: Record<string, unknown>) {
  const res = await send(h, `/workflows/${workflowId}/trigger`, { input });
  expect(res.statusCode, res.body).toBe(202);
  const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
  const row = await sql<{
    throttle_key: string | null;
    throttle_limit: number | null;
    throttle_period_ms: number | null;
    concurrency_key: string | null;
    required_features: string[];
    state: string;
  }>`
    SELECT j.throttle_key, j.throttle_limit, j.throttle_period_ms, j.concurrency_key,
           r.required_features, j.state
      FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.run_id = ${runId}`.execute(h.db);
  return row.rows[0];
}

describe('throttle keys (REQ-266)', () => {
  it('REQ-266: with the flags on a throttled run is queued with its throttle and needs a throttle-counting worker', async () => {
    const throttle = { key: 'cust-{{trigger.body.customer}}', limit: 10, period_seconds: 60 };
    expect((await publish(on, 'wf_tk_throttled', { throttle })).statusCode).toBe(200);
    expect(await jobOf(on, 'wf_tk_throttled', { customer: 'c_9' })).toEqual({
      throttle_key: 'cust-c_9',
      throttle_limit: 10,
      throttle_period_ms: 60_000,
      concurrency_key: null,
      required_features: ['throttle_keys'],
      state: 'ready',
    });
    const both = { throttle, concurrency: { key: 'all', limit: 3 } };
    expect((await publish(on, 'wf_tk_both', both)).statusCode).toBe(200);
    const job = await jobOf(on, 'wf_tk_both', { customer: 'c_1' });
    expect(job).toMatchObject({ throttle_key: 'cust-c_1', concurrency_key: 'all' });
    expect([...(job?.required_features ?? [])].sort()).toEqual([
      'concurrency_keys',
      'throttle_keys',
    ]);
  });

  it('REQ-266: a period or limit out of range and a node output in the key are refused at their paths', async () => {
    const res = await publish(on, 'wf_tk_bad', {
      throttle: { key: '{{nodes.say.output.id}}', limit: 0, period_seconds: 90_000 },
    });
    expect(res.statusCode).toBe(422);
    const details = ErrorBody.parse(JSON.parse(res.body)).error.details ?? [];
    expect(details.map((d) => [d.code, d.path])).toEqual(
      expect.arrayContaining([
        ['invalid_param_type', 'trigger.throttle.limit'],
        ['invalid_param_type', 'trigger.throttle.period_seconds'],
        ['invalid_template', 'trigger.throttle.key'],
      ]),
    );
  });

  it('REQ-266: with only concurrency keys on, and under graded, throttle is refused', async () => {
    for (const h of [keysOnly, graded]) {
      const res = await publish(h, 'wf_tk_flagless', {
        throttle: { key: 'k', limit: 1, period_seconds: 1 },
      });
      expect(res.statusCode).toBe(422);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('unknown_trigger_config');
    }
  });

  it('REQ-266: under an intake hold a throttled run waits parked with its throttle and needs a throttle-counting worker', async () => {
    const throttle = { key: 'vendor', limit: 2, period_seconds: 60 };
    expect((await publish(holding, 'wf_tk_held', { throttle })).statusCode).toBe(200);
    const placed = await holding.app.inject({
      method: 'PUT',
      url: '/workflows/wf_tk_held/intake-hold',
      headers: JSON_HEADERS,
      payload: JSON.stringify({}),
    });
    expect(placed.statusCode, placed.body).toBe(200);
    expect(await jobOf(holding, 'wf_tk_held', {})).toEqual({
      throttle_key: 'vendor',
      throttle_limit: 2,
      throttle_period_ms: 60_000,
      concurrency_key: null,
      required_features: ['throttle_keys'],
      state: 'parked',
    });
  });
});
