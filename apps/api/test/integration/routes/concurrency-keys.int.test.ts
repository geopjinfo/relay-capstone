import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-264 (D-1694): `trigger.concurrency` publishes only with RELAY_CONCURRENCY_KEYS, and a run's
// job carries the key read from its input once, with the limit.
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let on: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
let holding: ApiHarness;
beforeAll(async () => {
  [on, off, graded, holding] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_CONCURRENCY_KEYS: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_CONCURRENCY_KEYS: 'true',
        RELAY_INTAKE_HOLD: 'true',
      },
    }),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), off.close(), graded.close(), holding.close()]);
});

function def(id: string, trigger: Record<string, unknown>): Record<string, unknown> {
  return {
    id,
    name: `Concurrency ${id}`,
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

async function jobOf(
  h: ApiHarness,
  workflowId: string,
  input: Record<string, unknown>,
): Promise<{ key: string | null; limit: number | null; needs: string[]; state?: string }> {
  const res = await send(h, `/workflows/${workflowId}/trigger`, { input });
  expect(res.statusCode, res.body).toBe(202);
  const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
  const row = await sql<{
    concurrency_key: string | null;
    concurrency_limit: number | null;
    required_features: string[];
    state: string;
  }>`
    SELECT j.concurrency_key, j.concurrency_limit, r.required_features, j.state
      FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.run_id = ${runId}`.execute(h.db);
  const r = row.rows[0];
  return {
    key: r?.concurrency_key ?? null,
    limit: r?.concurrency_limit ?? null,
    needs: r?.required_features ?? [],
    ...(h === holding ? { state: r?.state ?? '' } : {}),
  };
}

describe('concurrency keys (REQ-264)', () => {
  it('REQ-264: with the flag on a keyed run is queued with its key and limit and needs the keyed claim', async () => {
    const concurrency = { key: 'tenant-{{trigger.body.tenant_id}}', limit: 2 };
    expect((await publish(on, 'wf_ck_keyed', { concurrency })).statusCode).toBe(200);
    expect((await publish(on, 'wf_ck_plain', {})).statusCode).toBe(200);
    expect(await jobOf(on, 'wf_ck_keyed', { tenant_id: 't_1' })).toEqual({
      key: 'tenant-t_1',
      limit: 2,
      needs: ['concurrency_keys'],
    });
    expect(await jobOf(on, 'wf_ck_keyed', {})).toEqual({
      key: '',
      limit: 2,
      needs: ['concurrency_keys'],
    });
    expect(await jobOf(on, 'wf_ck_plain', { tenant_id: 't_1' })).toEqual({
      key: null,
      limit: null,
      needs: [],
    });
  });

  it('REQ-264: a node output in the key and a limit out of range are refused at their paths', async () => {
    const res = await publish(on, 'wf_ck_bad', {
      concurrency: { key: '{{nodes.say.output.id}}', limit: 0 },
    });
    expect(res.statusCode).toBe(422);
    const details = ErrorBody.parse(JSON.parse(res.body)).error.details ?? [];
    expect(details.map((d) => [d.code, d.path])).toEqual(
      expect.arrayContaining([
        ['invalid_param_type', 'trigger.concurrency.limit'],
        ['invalid_template', 'trigger.concurrency.key'],
      ]),
    );
  });

  it('REQ-264: with the flag off, as by default, and under graded, concurrency is refused', async () => {
    for (const h of [off, graded]) {
      const res = await publish(h, 'wf_ck_flagless', { concurrency: { key: 'k', limit: 1 } });
      expect(res.statusCode).toBe(422);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('unknown_trigger_config');
    }
  });

  it('REQ-264: under an intake hold a keyed run waits parked with its key, and the release keeps it', async () => {
    const concurrency = { key: 'tenant-{{trigger.body.tenant_id}}', limit: 3 };
    expect((await publish(holding, 'wf_ck_held', { concurrency })).statusCode).toBe(200);
    const placed = await holding.app.inject({
      method: 'PUT',
      url: '/workflows/wf_ck_held/intake-hold',
      headers: JSON_HEADERS,
      payload: JSON.stringify({}),
    });
    expect(placed.statusCode, placed.body).toBe(200);
    expect(await jobOf(holding, 'wf_ck_held', { tenant_id: 't_9' })).toEqual({
      key: 'tenant-t_9',
      limit: 3,
      needs: ['concurrency_keys'],
      state: 'parked',
    });
    const released = await holding.app.inject({
      method: 'DELETE',
      url: '/workflows/wf_ck_held/intake-hold',
      headers: AUTH,
    });
    expect(released.statusCode, released.body).toBeLessThan(300);
    const { rows } = await sql<{ state: string; concurrency_key: string | null }>`
      SELECT j.state, j.concurrency_key FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.workflow_id = 'wf_ck_held'`.execute(holding.db);
    expect(rows).toEqual([{ state: 'ready', concurrency_key: 'tenant-t_9' }]);
  });
});
