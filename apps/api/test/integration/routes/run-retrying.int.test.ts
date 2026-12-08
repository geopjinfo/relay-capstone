import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, ProductionRunList, RunList, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-369 part one: the run list finds runs whose step is waiting to retry, and says when.
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
  await publish(prod);
  await publish(graded);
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

async function publish(h: ApiHarness): Promise<void> {
  const created = await send(h, 'POST', '/workflows', {
    id: 'wf_retrying',
    name: 'Retrying',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'call',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
  });
  expect(created.statusCode, created.body).toBe(201);
  expect((await send(h, 'POST', '/workflows/wf_retrying/publish')).statusCode).toBe(200);
}

async function run(h: ApiHarness): Promise<string> {
  const res = await send(h, 'POST', '/workflows/wf_retrying/trigger', { input: {} });
  expect(res.statusCode, res.body).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

/** A running run whose first step failed `failed` times and waits for its next attempt. */
async function retrying(h: ApiHarness, failed: number, next: string): Promise<string> {
  const runId = await run(h);
  await sql`UPDATE runs SET status = 'running', started_at = now() WHERE id = ${runId}`.execute(
    h.db,
  );
  await sql`INSERT INTO steps (run_id, step_seq, node_id, node_type, status, attempt,
      next_attempt_at, error)
    VALUES (${runId}, 1, 'call', 'notify', 'retry_wait', ${failed}, ${next}::timestamptz,
      ${JSON.stringify({ code: 'upstream_5xx', message: 'mock-world 503' })}::jsonb)`.execute(h.db);
  return runId;
}

const list = async (h: ApiHarness, query: string) => {
  const res = await send(h, 'GET', `/runs?workflowId=wf_retrying&${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return ProductionRunList.parse(JSON.parse(res.body)).runs;
};

describe('runs waiting to retry (REQ-369 part one)', () => {
  it('REQ-369: retrying=true lists only running runs with a step waiting to retry', async () => {
    const waiting = await retrying(prod, 2, '2026-12-08T14:02:00Z');
    const plain = await run(prod);
    const ids = (await list(prod, 'retrying=true')).map((r) => r.run_id);
    expect(ids).toContain(waiting);
    expect(ids).not.toContain(plain);
    // It narrows the other filters as usual: the queued run the status alone lists is left out.
    expect((await list(prod, 'status=queued')).map((r) => r.run_id)).toContain(plain);
    expect(await list(prod, 'retrying=true&status=queued')).toEqual([]);
    const running = (await list(prod, 'retrying=true&status=running')).map((r) => r.run_id);
    expect(running).toContain(waiting);
    expect(running).not.toContain(plain);
    expect(await list(prod, `retrying=true&idPrefix=${plain}`)).toEqual([]);
    // A retry left behind by a run that ended no longer counts.
    await sql`UPDATE runs SET status = 'failed', finished_at = now() WHERE id = ${waiting}`.execute(
      prod.db,
    );
    expect((await list(prod, 'retrying=true')).map((r) => r.run_id)).not.toContain(waiting);
  });

  it('REQ-369: each production row carries its open retry, and null without one', async () => {
    const waiting = await retrying(prod, 2, '2026-12-08T14:02:00Z');
    const plain = await run(prod);
    const rows = await list(prod, 'limit=50');
    expect(rows.find((r) => r.run_id === waiting)?.retry).toEqual({
      node_id: 'call',
      step_seq: 1,
      failed_attempts: 2,
      next_attempt_at: '2026-12-08T14:02:00.000Z',
    });
    expect(rows.find((r) => r.run_id === plain)?.retry).toBeNull();
  });

  it('REQ-369: the graded list refuses the filter and its rows stay as they were', async () => {
    const waiting = await retrying(graded, 1, '2026-12-08T14:02:00Z');
    const refused = await send(graded, 'GET', '/runs?retrying=true');
    expect(refused.statusCode).toBe(400);
    ErrorBody.parse(JSON.parse(refused.body));
    const res = await send(graded, 'GET', '/runs?workflowId=wf_retrying');
    expect(res.statusCode).toBe(200);
    // RunList is strict, so a retry field would fail the parse.
    const rows = RunList.parse(JSON.parse(res.body)).runs;
    expect(rows.map((r) => r.run_id)).toContain(waiting);
  });
});
