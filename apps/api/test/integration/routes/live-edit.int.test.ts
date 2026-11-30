import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { ErrorBody, TriggerResponse, Workflow } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let live: ApiHarness;
let prodOff: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [live, prodOff, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_LIVE_EDIT: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([live.close(), prodOff.close(), graded.close()]);
});

function hook(id: string, secret: string, message: string): Record<string, unknown> {
  return {
    id,
    name: `Hook ${id}`,
    trigger: { type: 'webhook', secret },
    entry: 'say',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      { id: 'say', type: 'notify', params: { channel: 'chat', to: '#x', message }, next: null },
    ],
  };
}

const send = (h: ApiHarness, method: 'POST' | 'PUT', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
const fire = (h: ApiHarness, id: string, secret: string) =>
  h.app.inject({
    method: 'POST',
    url: `/hooks/${id}`,
    headers: { 'content-type': 'application/json', 'x-relay-secret': secret },
    payload: '{}',
  });

async function ranOn(h: ApiHarness, runId: string): Promise<{ version: number; message: string }> {
  const row = await sql<{ version: number; message: string }>`
    SELECT workflow_version AS version,
           definition_snapshot #>> '{nodes,0,params,message}' AS message
    FROM runs WHERE id = ${runId}`.execute(h.db);
  const first = row.rows[0];
  if (first === undefined) throw new Error(`no run ${runId}`);
  return first;
}

async function published(h: ApiHarness, id: string, secret: string, message: string) {
  expect((await send(h, 'POST', '/workflows', hook(id, secret, message))).statusCode).toBe(201);
  expect((await send(h, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(200);
}

describe('workflow versions and live edit', () => {
  it('REQ-220: with RELAY_LIVE_EDIT an edit keeps the published version serving hooks and triggers until the next publish', async () => {
    const id = 'wf_t_live';
    await published(live, id, 'whsec_one', 'v1');
    const edit = await send(live, 'PUT', `/workflows/${id}`, hook(id, 'whsec_two', 'v2'));
    expect(edit.statusCode).toBe(200);
    expect(Workflow.parse(JSON.parse(edit.body))).toMatchObject({ status: 'published' });

    // The hook still answers to the published secret, not the draft's, and runs version 1.
    expect((await fire(live, id, 'whsec_two')).statusCode).toBe(403);
    const hooked = await fire(live, id, 'whsec_one');
    expect(hooked.statusCode).toBe(202);
    expect(await ranOn(live, TriggerResponse.parse(JSON.parse(hooked.body)).run_id)).toEqual({
      version: 1,
      message: 'v1',
    });
    const manual = await send(live, 'POST', `/workflows/${id}/trigger`, { input: {} });
    expect(await ranOn(live, TriggerResponse.parse(JSON.parse(manual.body)).run_id)).toEqual({
      version: 1,
      message: 'v1',
    });

    expect((await send(live, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(200);
    expect((await fire(live, id, 'whsec_one')).statusCode).toBe(403);
    const after = await fire(live, id, 'whsec_two');
    expect(await ranOn(live, TriggerResponse.parse(JSON.parse(after.body)).run_id)).toEqual({
      version: 2,
      message: 'v2',
    });
  });

  it('REQ-220: with live edit on, a draft that fails validation never reaches the serving version', async () => {
    const id = 'wf_t_live_bad';
    await published(live, id, 'whsec_bad', 'ok');
    const broken = { ...hook(id, 'whsec_bad', 'ok'), entry: 'ghost' };
    expect((await send(live, 'PUT', `/workflows/${id}`, broken)).statusCode).toBe(200);
    expect((await send(live, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(422);
    const res = await fire(live, id, 'whsec_bad');
    expect(res.statusCode).toBe(202);
    expect((await ranOn(live, TriggerResponse.parse(JSON.parse(res.body)).run_id)).version).toBe(1);
  });

  it('REQ-220: without the flag, production and graded keep D-024: an edit takes the workflow to draft and its hook is a 409', async () => {
    for (const h of [prodOff, graded]) {
      const id = 'wf_t_d024';
      await published(h, id, 'whsec_d', 'v1');
      const edit = await send(h, 'PUT', `/workflows/${id}`, hook(id, 'whsec_d', 'v2'));
      expect(Workflow.parse(JSON.parse(edit.body)).status).toBe('draft');
      const res = await fire(h, id, 'whsec_d');
      expect(res.statusCode).toBe(409);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('workflow_not_published');
      // Publishing again freezes the edit as version 2; the graded response shape is unchanged.
      const pub = await send(h, 'POST', `/workflows/${id}/publish`);
      expect(pub.statusCode).toBe(200);
      expect(JSON.parse(pub.body)).not.toHaveProperty('version');
      const hooked = await fire(h, id, 'whsec_d');
      expect(await ranOn(h, TriggerResponse.parse(JSON.parse(hooked.body)).run_id)).toEqual({
        version: 2,
        message: 'v2',
      });
    }
  });
});
