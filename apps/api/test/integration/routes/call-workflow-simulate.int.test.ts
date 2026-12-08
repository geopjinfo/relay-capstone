import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, SimulationEvent } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let on: ApiHarness;
let off: ApiHarness;
beforeAll(async () => {
  [on, off] = await Promise.all([
    startApi({
      env: { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true', RELAY_SUBWORKFLOWS: 'true' },
    }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' } }),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), off.close()]);
});

const body = (children?: unknown) => ({
  definition: {
    id: 'wf_sim_onboard',
    name: 'Sim onboard',
    trigger: { type: 'manual' },
    entry: 'provision',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'provision',
        type: 'call_workflow',
        params: { workflow_id: 'wf_provision', timeout_seconds: 600 },
        next: null,
      },
    ],
  },
  trigger: { body: {} },
  ...(children === undefined ? {} : { children }),
});

const simulate = (h: ApiHarness, payload: unknown) =>
  h.app.inject({
    method: 'POST',
    url: '/sandbox/simulate',
    headers: JSON_HEADERS,
    payload: JSON.stringify(payload),
  });

describe('call_workflow in POST /sandbox/simulate (REQ-285)', () => {
  it('REQ-285: plays the called run from the children fixture, never starting one', async () => {
    const res = await simulate(
      on,
      body({ provision: { status: 'succeeded', output: { account: 'ada' } } }),
    );
    expect(res.statusCode, res.body).toBe(200);
    const events = res.body
      .trimEnd()
      .split('\n')
      .map((l) => SimulationEvent.parse(JSON.parse(l)));
    expect(events[1]).toMatchObject({
      node_id: 'provision',
      status: 'succeeded',
      output: { run_id: 'sim_child_1', status: 'succeeded', output: { account: 'ada' } },
    });
    expect(events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
    const runs = await on.db
      .selectFrom('runs')
      .select('id')
      .where('workflow_id', '=', 'wf_provision')
      .execute();
    expect(runs).toEqual([]);
  });

  it('REQ-285: without RELAY_SUBWORKFLOWS the simulator refuses the step, as publish does', async () => {
    const res = await simulate(off, body());
    expect(res.statusCode).toBe(422);
    const { error } = ErrorBody.parse(JSON.parse(res.body));
    expect(error.code).toBe('invalid_node_type');
    expect(error.message).toContain('call_workflow');
  });
});
