import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, RunAcknowledgement, RunList, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
  await publish(prod, 'wf_ack');
  await publish(graded, 'wf_ack');
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

const send = (h: ApiHarness, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function publish(h: ApiHarness, id: string): Promise<void> {
  const created = await send(h, 'POST', '/workflows', {
    id,
    name: 'Acknowledge',
    trigger: { type: 'manual' },
    entry: 'say',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
  });
  expect(created.statusCode, created.body).toBe(201);
  expect((await send(h, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(200);
}

async function run(h: ApiHarness, status?: 'failed' | 'cancelled' | 'succeeded'): Promise<string> {
  const res = await send(h, 'POST', '/workflows/wf_ack/trigger', { input: {} });
  expect(res.statusCode, res.body).toBe(202);
  const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
  if (status !== undefined)
    await sql`UPDATE runs SET status = ${status}, started_at = now(), finished_at = now()
      WHERE id = ${runId}`.execute(h.db);
  return runId;
}

async function attention(h: ApiHarness): Promise<string[]> {
  const res = await send(h, 'GET', '/runs?status=failed,cancelled&unacknowledged=true&limit=200');
  expect(res.statusCode, res.body).toBe(200);
  return RunList.parse(JSON.parse(res.body)).runs.map((r) => r.run_id);
}

async function acknowledgements(h: ApiHarness, runId: string) {
  const { rows } = await sql<{ actor_type: string; area: string; summary: unknown }>`
    SELECT actor_type, area, summary FROM audit_events
    WHERE action = 'acknowledged' AND target_type = 'run' AND target_id = ${runId}`.execute(h.db);
  return rows;
}

const runRow = async (h: ApiHarness, runId: string) =>
  (await sql`SELECT * FROM runs WHERE id = ${runId}`.execute(h.db)).rows[0];

describe('run acknowledgement (REQ-372)', () => {
  it('REQ-372: a failed or cancelled run stays on the attention list until it is acknowledged', async () => {
    const failed = await run(prod, 'failed');
    const cancelled = await run(prod, 'cancelled');
    const succeeded = await run(prod, 'succeeded');
    const before = await attention(prod);
    expect(before).toEqual(expect.arrayContaining([failed, cancelled]));
    expect(before).not.toContain(succeeded);

    const res = await send(prod, 'POST', `/runs/${failed}/acknowledge`);
    expect(res.statusCode, res.body).toBe(200);
    expect(RunAcknowledgement.parse(JSON.parse(res.body)).run_id).toBe(failed);

    const after = await attention(prod);
    expect(after).not.toContain(failed);
    expect(after).toContain(cancelled);
    // The plain list is unchanged: the filter is opt-in.
    const all = await send(prod, 'GET', '/runs?status=failed&limit=200');
    expect(RunList.parse(JSON.parse(all.body)).runs.map((r) => r.run_id)).toContain(failed);
  });

  it('REQ-372: the acknowledgement is one audit row and never changes the run', async () => {
    const runId = await run(prod, 'failed');
    const row = await runRow(prod, runId);
    const first = await send(prod, 'POST', `/runs/${runId}/acknowledge`);
    expect(first.statusCode, first.body).toBe(200);
    const again = await send(prod, 'POST', `/runs/${runId}/acknowledge`);
    expect(again.statusCode, again.body).toBe(200);
    // Again answers with the first time and writes nothing.
    expect(RunAcknowledgement.parse(JSON.parse(again.body))).toEqual(
      RunAcknowledgement.parse(JSON.parse(first.body)),
    );
    expect(await acknowledgements(prod, runId)).toEqual([
      {
        actor_type: 'demo_token',
        area: 'runs',
        summary: { status: 'failed', workflow_id: 'wf_ack' },
      },
    ]);
    expect(await runRow(prod, runId)).toEqual(row);
  });

  it('REQ-372: a run that has not finished cannot be acknowledged, and an unknown run is a 404', async () => {
    const queued = await run(prod);
    const live = await send(prod, 'POST', `/runs/${queued}/acknowledge`);
    expect(live.statusCode, live.body).toBe(409);
    expect(ErrorBody.parse(JSON.parse(live.body)).error.code).toBe('run_not_finished');
    expect(await acknowledgements(prod, queued)).toEqual([]);

    const missing = await send(prod, 'POST', '/runs/run_missing/acknowledge');
    expect(missing.statusCode, missing.body).toBe(404);
  });

  it('REQ-372: the graded profile has no acknowledge route and refuses the filter', async () => {
    const runId = await run(graded, 'failed');
    expect((await send(graded, 'POST', `/runs/${runId}/acknowledge`)).statusCode).toBe(404);
    const filtered = await send(graded, 'GET', '/runs?unacknowledged=true');
    expect(filtered.statusCode, filtered.body).toBe(400);
  });
});
