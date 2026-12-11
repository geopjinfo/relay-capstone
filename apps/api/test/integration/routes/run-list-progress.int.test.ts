import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, ProductionRunList, RunList, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-227: production run rows say how far each run got, and the list finds the slow ones.
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
  await Promise.all([publish(prod), publish(graded)]);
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
    id: 'wf_progress',
    name: 'Progress',
    trigger: { type: 'manual' },
    entry: 'a',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      { id: 'a', type: 'notify', params: { channel: 'chat', to: '#x', message: 'a' }, next: 'b' },
      { id: 'b', type: 'notify', params: { channel: 'chat', to: '#x', message: 'b' }, next: null },
    ],
  });
  expect(created.statusCode, created.body).toBe(201);
  expect((await send(h, 'POST', '/workflows/wf_progress/publish')).statusCode).toBe(200);
}

async function run(h: ApiHarness): Promise<string> {
  const res = await send(h, 'POST', '/workflows/wf_progress/trigger', { input: {} });
  expect(res.statusCode, res.body).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

/** Writes step rows with these statuses, in order from step 1. */
async function steps(h: ApiHarness, runId: string, statuses: readonly string[]): Promise<void> {
  for (const [i, status] of statuses.entries())
    await sql`INSERT INTO steps (run_id, step_seq, node_id, node_type, status, finished_at)
      VALUES (${runId}, ${i + 1}, ${i === 0 ? 'a' : 'b'}, 'notify', ${status},
        ${status === 'succeeded' || status === 'failed' ? sql`now()` : null})`.execute(h.db);
}

/** Ends the run after it took `ms`. */
async function finish(h: ApiHarness, runId: string, status: string, ms: number): Promise<void> {
  await sql`UPDATE runs SET status = ${status}, started_at = now() - make_interval(secs => ${ms}::double precision / 1000),
      finished_at = now() WHERE id = ${runId}`.execute(h.db);
}

const list = async (h: ApiHarness, query: string) => {
  const res = await send(h, 'GET', `/runs?workflowId=wf_progress&limit=50&${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return ProductionRunList.parse(JSON.parse(res.body)).runs;
};

describe('run list progress and duration filter (REQ-227)', () => {
  it('REQ-227: each production row counts its step rows and the ones that succeeded', async () => {
    const done = await run(prod);
    await steps(prod, done, ['succeeded', 'succeeded']);
    const broke = await run(prod);
    await steps(prod, broke, ['succeeded', 'failed']);
    const fresh = await run(prod);
    const rows = await list(prod, '');
    const of = (id: string) => rows.find((r) => r.run_id === id)?.steps;
    expect(of(done)).toEqual({ total: 2, succeeded: 2 });
    expect(of(broke)).toEqual({ total: 2, succeeded: 1 });
    // A queued run has no step row yet.
    expect(of(fresh)).toEqual({ total: 0, succeeded: 0 });
  });

  it('REQ-227: minDurationMs lists only finished runs that took at least that long', async () => {
    const slow = await run(prod);
    await finish(prod, slow, 'succeeded', 90_000);
    const quick = await run(prod);
    await finish(prod, quick, 'failed', 2_000);
    const edge = await run(prod);
    await finish(prod, edge, 'succeeded', 60_000);
    // Running for minutes but not finished: it has no duration yet, so it isn't listed.
    const live = await run(prod);
    await sql`UPDATE runs SET status = 'running', started_at = now() - interval '5 minutes'
      WHERE id = ${live}`.execute(prod.db);
    const ids = (await list(prod, 'minDurationMs=60000')).map((r) => r.run_id);
    expect(ids).toContain(slow);
    expect(ids).toContain(edge);
    expect(ids).not.toContain(quick);
    expect(ids).not.toContain(live);
    // It combines with the other filters as AND.
    expect((await list(prod, 'minDurationMs=60000&status=failed')).map((r) => r.run_id)).toEqual(
      [],
    );
    expect(await list(prod, `minDurationMs=1&idPrefix=${quick}`)).toHaveLength(1);
  });

  it('REQ-227: a minDurationMs that is not a whole number over 0 is a 400', async () => {
    for (const bad of ['0', '007', '-5', '1.5', 'slow']) {
      const res = await send(prod, 'GET', `/runs?minDurationMs=${bad}`);
      expect(res.statusCode, bad).toBe(400);
      ErrorBody.parse(JSON.parse(res.body));
    }
  });

  it('REQ-227: the graded list refuses minDurationMs and its rows carry no step counts', async () => {
    await run(graded);
    const refused = await send(graded, 'GET', '/runs?minDurationMs=1000');
    expect(refused.statusCode).toBe(400);
    ErrorBody.parse(JSON.parse(refused.body));
    const res = await send(graded, 'GET', '/runs?workflowId=wf_progress');
    expect(res.statusCode).toBe(200);
    // RunList is strict, so a steps field would fail the parse.
    expect(RunList.parse(JSON.parse(res.body)).runs.length).toBeGreaterThan(0);
  });
});
