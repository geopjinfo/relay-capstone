import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProductionRunResponse, RerunResponse, Run, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

function def(id: string, message: string): Record<string, unknown> {
  return {
    id,
    name: `Version ${id}`,
    trigger: { type: 'manual' },
    entry: 'say',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      { id: 'say', type: 'notify', params: { channel: 'chat', to: '#x', message }, next: null },
    ],
  };
}

const send = (h: ApiHarness, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function publish(h: ApiHarness, id: string, message: string, create: boolean) {
  const save = create
    ? await send(h, 'POST', '/workflows', def(id, message))
    : await send(h, 'PUT', `/workflows/${id}`, def(id, message));
  expect(save.statusCode, save.body).toBe(create ? 201 : 200);
  expect((await send(h, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(200);
}

async function trigger(h: ApiHarness, id: string): Promise<string> {
  const res = await send(h, 'POST', `/workflows/${id}/trigger`, { input: {} });
  expect(res.statusCode, res.body).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

async function read(h: ApiHarness, runId: string, summary = false) {
  const res = await send(h, 'GET', `/runs/${runId}${summary ? '?steps=summary' : ''}`);
  expect(res.statusCode, res.body).toBe(200);
  const body: unknown = JSON.parse(res.body);
  return body;
}

describe('run version (REQ-374)', () => {
  it('REQ-374: production names the version each run executes, which a later publish leaves alone', async () => {
    await publish(prod, 'wf_rv_one', 'one', true);
    const first = await trigger(prod, 'wf_rv_one');
    await publish(prod, 'wf_rv_one', 'two', false);
    const second = await trigger(prod, 'wf_rv_one');
    expect(ProductionRunResponse.parse(await read(prod, first))).toMatchObject({
      workflow_version: 1,
    });
    expect(ProductionRunResponse.parse(await read(prod, second))).toMatchObject({
      workflow_version: 2,
    });
    expect(ProductionRunResponse.parse(await read(prod, first, true))).toMatchObject({
      workflow_version: 1,
    });
  });

  it('REQ-374: a re-run of the original version keeps that version after a newer publish', async () => {
    await publish(prod, 'wf_rv_rerun', 'one', true);
    const runId = await trigger(prod, 'wf_rv_rerun');
    await sql`UPDATE runs SET status = 'failed', finished_at = now() WHERE id = ${runId}`.execute(
      prod.db,
    );
    await publish(prod, 'wf_rv_rerun', 'two', false);
    const res = await send(prod, 'POST', `/runs/${runId}/rerun`, { confirm: true });
    expect(res.statusCode, res.body).toBe(202);
    const again = RerunResponse.parse(JSON.parse(res.body)).run_id;
    expect(ProductionRunResponse.parse(await read(prod, again))).toMatchObject({
      workflow_version: 1,
    });
  });

  it('REQ-374: a run from before versions has no workflow_version rather than a made-up one', async () => {
    await publish(prod, 'wf_rv_old', 'old', true);
    const runId = await trigger(prod, 'wf_rv_old');
    await sql`UPDATE runs SET workflow_version = NULL WHERE id = ${runId}`.execute(prod.db);
    for (const summary of [false, true]) {
      const run = ProductionRunResponse.parse(await read(prod, runId, summary));
      expect(run).not.toHaveProperty('workflow_version');
    }
  });

  it('REQ-374: the graded profile answers the v1 run shape, without workflow_version', async () => {
    await publish(graded, 'wf_rv_graded', 'graded', true);
    const runId = await trigger(graded, 'wf_rv_graded');
    const body = await read(graded, runId);
    expect(body).not.toHaveProperty('workflow_version');
    expect(() => Run.parse(body)).not.toThrow();
  });
});
