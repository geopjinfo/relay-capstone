import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, RerunResponse, Run, RunVersion, TriggerResponse } from '@relay/contract';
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

async function version(h: ApiHarness, runId: string) {
  const res = await send(h, 'GET', `/runs/${runId}/version`);
  expect(res.statusCode, res.body).toBe(200);
  return RunVersion.parse(JSON.parse(res.body));
}

describe('run version (REQ-374)', () => {
  it('REQ-374: production names the version each run executes and the one serving now', async () => {
    await publish(prod, 'wf_rv_one', 'one', true);
    const first = await trigger(prod, 'wf_rv_one');
    await publish(prod, 'wf_rv_one', 'two', false);
    const second = await trigger(prod, 'wf_rv_one');
    expect(await version(prod, first)).toEqual({
      run_id: first,
      workflow_id: 'wf_rv_one',
      workflow_version: 1,
      current_version: 2,
    });
    expect(await version(prod, second)).toMatchObject({ workflow_version: 2, current_version: 2 });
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
    expect(await version(prod, again)).toMatchObject({ workflow_version: 1, current_version: 2 });
  });

  it('REQ-374: a run from before versions answers null rather than a made-up version', async () => {
    await publish(prod, 'wf_rv_old', 'old', true);
    const runId = await trigger(prod, 'wf_rv_old');
    await sql`UPDATE runs SET workflow_version = NULL WHERE id = ${runId}`.execute(prod.db);
    expect(await version(prod, runId)).toMatchObject({
      workflow_version: null,
      current_version: 1,
    });
  });

  it('REQ-374: a workflow saved back to a draft has no current version to compare', async () => {
    await publish(prod, 'wf_rv_draft', 'one', true);
    const runId = await trigger(prod, 'wf_rv_draft');
    const save = await send(prod, 'PUT', '/workflows/wf_rv_draft', def('wf_rv_draft', 'edited'));
    expect(save.statusCode, save.body).toBe(200);
    expect(await version(prod, runId)).toMatchObject({
      workflow_version: 1,
      current_version: null,
    });
  });

  it('REQ-374: an unknown run is a 404', async () => {
    const res = await send(prod, 'GET', '/runs/run_missing/version');
    expect(res.statusCode).toBe(404);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('not_found');
  });

  it('REQ-374: the graded profile has no such route and keeps the v1 run shape', async () => {
    await publish(graded, 'wf_rv_graded', 'graded', true);
    const runId = await trigger(graded, 'wf_rv_graded');
    expect((await send(graded, 'GET', `/runs/${runId}/version`)).statusCode).toBe(404);
    const run = await send(graded, 'GET', `/runs/${runId}`);
    expect(() => Run.parse(JSON.parse(run.body))).not.toThrow();
  });
});
