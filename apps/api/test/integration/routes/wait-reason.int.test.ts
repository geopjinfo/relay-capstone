import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, RunWaitReason, TriggerResponse } from '@relay/contract';
import { DEFAULT_ORG_ID } from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-382 (D-1763): GET /runs/{id}/wait-reason, production with RELAY_CONCURRENCY_KEYS only.
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let on: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [on, off, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_CONCURRENCY_KEYS: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), off.close(), graded.close()]);
});

const send = (h: ApiHarness, url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function keyedWorkflow(h: ApiHarness, id: string, limit: number): Promise<void> {
  const def = {
    id,
    name: `Wait ${id}`,
    trigger: { type: 'manual', concurrency: { key: 'tenant={{trigger.body.tenant}}', limit } },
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
  expect((await send(h, '/workflows', def)).statusCode).toBe(201);
  expect((await send(h, `/workflows/${id}/publish`)).statusCode).toBe(200);
}

async function trigger(h: ApiHarness, id: string, tenant: string): Promise<string> {
  const res = await send(h, `/workflows/${id}/trigger`, { input: { tenant } });
  expect(res.statusCode, res.body).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

/** Stands in for a worker holding the lease; the claim itself is REQ-264's test. */
const lease = (h: ApiHarness, runId: string) =>
  sql`UPDATE jobs SET state = 'leased', lease_owner = 'w-test',
             lease_expires_at = now() + interval '1 minute' WHERE run_id = ${runId}`.execute(h.db);
const finish = (h: ApiHarness, runId: string) =>
  sql`UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL
       WHERE run_id = ${runId}`.execute(h.db);

const reasonOf = async (h: ApiHarness, runId: string) => {
  const res = await h.app.inject({
    method: 'GET',
    url: `/runs/${runId}/wait-reason`,
    headers: AUTH,
  });
  return { status: res.statusCode, body: res.body };
};

describe('wait reason (REQ-382)', () => {
  it('REQ-382: a due run behind its full key says which key and how many hold it, then clears', async () => {
    await keyedWorkflow(on, 'wf_wait_full', 3);
    const holders = [
      await trigger(on, 'wf_wait_full', '42'),
      await trigger(on, 'wf_wait_full', '42'),
      await trigger(on, 'wf_wait_full', '42'),
    ];
    for (const id of holders) await lease(on, id);
    const waiting = await trigger(on, 'wf_wait_full', '42');
    const read = await reasonOf(on, waiting);
    expect(read.status, read.body).toBe(200);
    expect(RunWaitReason.parse(JSON.parse(read.body))).toEqual({
      waiting: { kind: 'concurrency_key', key: 'tenant=42', limit: 3, leased: 3 },
    });
    const [first] = holders;
    if (first === undefined) throw new Error('no holder');
    await finish(on, first);
    expect(RunWaitReason.parse(JSON.parse((await reasonOf(on, waiting)).body))).toEqual({
      waiting: null,
    });
  });

  it('REQ-382: another tenant of the same workflow is not held back', async () => {
    await keyedWorkflow(on, 'wf_wait_other', 1);
    await lease(on, await trigger(on, 'wf_wait_other', 'a'));
    const other = await trigger(on, 'wf_wait_other', 'b');
    expect(JSON.parse((await reasonOf(on, other)).body)).toEqual({ waiting: null });
  });

  it('REQ-382: an unknown run is 404 not_found', async () => {
    const read = await reasonOf(on, 'run_00000000000000000000000000');
    expect(read.status).toBe(404);
    expect(ErrorBody.parse(JSON.parse(read.body)).error.code).toBe('not_found');
  });

  it("REQ-382: another workspace's run is 404 not_found, even behind a full key", async () => {
    const otherWs = `ws_wait_${randomUUID().slice(0, 8)}`;
    await on.tdb.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($2, $1, 'Other')`, [
      DEFAULT_ORG_ID,
      otherWs,
    ]);
    const wf = await insertWorkflow(on.tdb.pool, { workspaceId: otherWs });
    const queuedIn = async (): Promise<string> => {
      const id = `run_${randomUUID()}`;
      await on.tdb.pool.query(
        `INSERT INTO runs (id, workflow_id, workspace_id, definition_snapshot, status, trigger_type,
                           input, trace_id)
         SELECT $1, w.id, w.workspace_id, w.definition, 'queued', 'manual', '{}', $3
           FROM workflows w WHERE w.id = $2`,
        [id, wf, randomUUID().replaceAll('-', '')],
      );
      await on.tdb.pool.query(
        `INSERT INTO jobs (run_id, workspace_id, state, run_at, concurrency_key, concurrency_limit)
         VALUES ($1, $2, 'ready', now(), 'tenant=1', 1)`,
        [id, otherWs],
      );
      return id;
    };
    const holder = await queuedIn();
    const waiting = await queuedIn();
    await lease(on, holder);
    const owner = await on.tdb.pool.query<{ workspace_id: string }>(
      'SELECT workspace_id FROM jobs WHERE run_id = $1',
      [waiting],
    );
    expect(owner.rows[0]?.workspace_id).toBe(otherWs);
    const read = await reasonOf(on, waiting);
    expect(read.status, read.body).toBe(404);
    expect(ErrorBody.parse(JSON.parse(read.body)).error.code).toBe('not_found');
  });

  it('REQ-382: without the flag, and under graded, the route does not exist', async () => {
    for (const h of [off, graded]) {
      expect(h.app.printRoutes()).not.toContain('wait-reason');
      expect((await reasonOf(h, 'run_00000000000000000000000000')).status).toBe(404);
    }
  });
});
