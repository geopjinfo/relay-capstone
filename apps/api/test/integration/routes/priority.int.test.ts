import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-265 (D-404): `trigger.priority` publishes only with RELAY_PRIORITY, and a high-priority
// run's job is queued with the configured credit.
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let on: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [on, off, graded] = await Promise.all([
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_PRIORITY: 'true',
        RELAY_PRIORITY_OFFSET_SECONDS: '30',
      },
    }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), off.close(), graded.close()]);
});

function def(id: string, trigger: Record<string, unknown>): Record<string, unknown> {
  return {
    id,
    name: `Priority ${id}`,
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

/** The job's credit and what the run needs from its worker. */
async function creditOf(
  h: ApiHarness,
  workflowId: string,
): Promise<{ credit: number; needs: string[] }> {
  const res = await send(h, `/workflows/${workflowId}/trigger`, { input: {} });
  expect(res.statusCode, res.body).toBe(202);
  const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
  const row = await sql<{ priority_ms: number; required_features: string[] }>`
    SELECT j.priority_ms, r.required_features
      FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.run_id = ${runId}`.execute(h.db);
  return { credit: row.rows[0]?.priority_ms ?? -1, needs: row.rows[0]?.required_features ?? [] };
}

describe('trigger priority (REQ-265)', () => {
  it('REQ-265: with RELAY_PRIORITY a high-priority run is queued with the credit, a normal one without', async () => {
    expect((await publish(on, 'wf_p_high', { priority: 'high' })).statusCode).toBe(200);
    expect((await publish(on, 'wf_p_normal', { priority: 'normal' })).statusCode).toBe(200);
    expect((await publish(on, 'wf_p_none', {})).statusCode).toBe(200);
    // Only a credit-aware worker may claim a credited run, whenever an older one joins.
    expect(await creditOf(on, 'wf_p_high')).toEqual({ credit: 30_000, needs: ['priority_credit'] });
    expect(await creditOf(on, 'wf_p_normal')).toEqual({ credit: 0, needs: [] });
    expect(await creditOf(on, 'wf_p_none')).toEqual({ credit: 0, needs: [] });
  });

  it('REQ-265: an unknown priority is refused at its path', async () => {
    const res = await publish(on, 'wf_p_bad', { priority: 'urgent' });
    expect(res.statusCode).toBe(422);
    const body = ErrorBody.parse(JSON.parse(res.body));
    expect(body.error.details?.find((d) => d.path === 'trigger.priority')?.code).toBe(
      'invalid_enum_value',
    );
  });

  it('REQ-265: with the flag off, as by default, and under graded, priority is refused', async () => {
    for (const h of [off, graded]) {
      const res = await publish(h, 'wf_p_flagless', { priority: 'high' });
      expect(res.statusCode).toBe(422);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('unknown_trigger_config');
    }
  });
});
