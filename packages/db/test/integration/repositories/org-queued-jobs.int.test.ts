import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPlanUsageRepository, createUnitOfWork } from '@relay/db';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

/** One run and its job in `state`, due `dueInMs` from now (negative: already due). */
async function job(
  workspaceId: string,
  state: 'ready' | 'leased' | 'done' | 'parked',
  dueInMs = -1000,
  priorityMs = 0,
): Promise<void> {
  const wf = await insertWorkflow(db.pool, { workspaceId });
  const runId = newRunId();
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, input, trace_id,
                       workspace_id)
     SELECT $1, w.id, w.definition, 'manual', '{}', $2, $3 FROM workflows w WHERE w.id = $4`,
    [runId, randomBytes(16).toString('hex'), workspaceId, wf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, workspace_id, state, run_at, priority_ms, lease_owner,
                       lease_expires_at)
     VALUES ($1, $2, $3, now() + $4 * interval '1 millisecond', $5,
             CASE WHEN $3 = 'leased' THEN 'w1' END,
             CASE WHEN $3 = 'leased' THEN now() + interval '1 minute' END)`,
    [runId, workspaceId, state, dueInMs, priorityMs],
  );
}

const queuedIn = (workspaceId: string, cap: number) =>
  createUnitOfWork(createDb(db.pool), (ex) => createPlanUsageRepository(ex, { counters: false }), {
    workspaceId,
  })
    .transaction(async (plan) => ({ ok: true, queued: await plan.queuedUpTo(cap) }))
    .then((res) => res.queued);

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_a', 'A'), ('org_b', 'B');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_a1', 'org_a', 'A1'),
      ('ws_a2', 'org_a', 'A2'), ('ws_b1', 'org_b', 'B1')`);
  // Org A: three due ready jobs over two workspaces, and four that aren't waiting for a worker.
  await job('ws_a1', 'ready');
  await job('ws_a1', 'ready');
  await job('ws_a2', 'ready');
  await job('ws_a1', 'leased');
  await job('ws_a1', 'done');
  await job('ws_a2', 'parked');
  await job('ws_a2', 'ready', 60_000);
  // Org B: five due ready jobs, none of them A's.
  for (let i = 0; i < 5; i += 1) await job('ws_b1', 'ready');
});
afterAll(async () => db.drop());

describe('org queued jobs (REQ-743)', () => {
  it("REQ-743: counts the due ready jobs of the transaction's whole org, from any of its workspaces", async () => {
    expect(await queuedIn('ws_a1', 100)).toBe(3);
    expect(await queuedIn('ws_a2', 100)).toBe(3);
    expect(await queuedIn('ws_b1', 100)).toBe(5);
  });

  it('REQ-743: stops counting at the cap, so a deep backlog costs at most the cap', async () => {
    expect(await queuedIn('ws_b1', 2)).toBe(2);
    expect(await queuedIn('ws_a1', 3)).toBe(3);
    expect(await queuedIn('ws_a1', 0)).toBe(0);
  });

  it('REQ-743: a job held back by its priority credit is not due yet, as queue admission counts', async () => {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_c', 'C');
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_c1', 'org_c', 'C1')`);
    await job('ws_c1', 'ready', -1000, 60_000);
    await job('ws_c1', 'ready', -1000, 0);
    expect(await queuedIn('ws_c1', 10)).toBe(1);
  });

  it('REQ-743: only the api role may ask, only with a workspace set, and only with a cap of 0 or more', async () => {
    const client = await db.pool.connect();
    const refused = async (role: string, workspace: string | null, cap: number, code: string) => {
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL ROLE ${role}`);
        if (workspace !== null) {
          await client.query("SELECT set_config('relay.workspace_id', $1, true)", [workspace]);
        }
        await expect(
          client.query('SELECT relay_org_queued_jobs($1) AS n', [cap]),
        ).rejects.toMatchObject({ code });
      } finally {
        await client.query('ROLLBACK');
      }
    };
    try {
      await refused('relay_worker', 'ws_a1', 10, '42501');
      await refused('relay_api', null, 10, '42501');
      await refused('relay_api', 'ws_missing', 10, '42501');
      await refused('relay_api', 'ws_a1', -1, '22023');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_a2', true)");
      const res = await client.query<{ n: number }>('SELECT relay_org_queued_jobs(10) AS n');
      expect(res.rows[0]?.n).toBe(3);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
