import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect, sql } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createPool, createRepositories, type ClaimOutcome, type Database } from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-719 part two: a claim returns the run's org with its workspace, so the worker can tell
// which org a step's call is made for (the org egress exception) without another round trip.
let db: TestDatabase;
let pool: pg.Pool;
let kdb: Kysely<Database>;
let workflowId: string;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  kdb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_co', 'Claim org')`);
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_co', 'org_co', 'Claim org')`,
  );
  workflowId = await insertWorkflow(db.pool, { workspaceId: 'ws_co' });
});
afterAll(async () => {
  await kdb.destroy();
  await db.drop();
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM jobs');
  await db.pool.query('DELETE FROM runs');
});

async function queue(): Promise<string> {
  const id = `run_${randomUUID()}`;
  await db.pool.query(
    `WITH r AS (
       INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         workspace_id)
       SELECT $1, w.id, w.definition, 'queued', 'manual', '{}', 'trace', 'ws_co' FROM workflows w
        WHERE w.id = $2
       RETURNING id)
     INSERT INTO jobs (run_id, state, run_at, workspace_id)
     SELECT id, 'ready', now() - interval '1 second', 'ws_co' FROM r`,
    [id, workflowId],
  );
  return id;
}

type Claim = 'claimFair' | 'claimNext' | 'claimKeyed' | 'claimBatch';

/** One claim as the worker role makes it, unscoped as the worker's claim transaction is. */
async function claim(kind: Claim): Promise<ClaimOutcome[]> {
  return kdb.transaction().execute(async (trx) => {
    await sql`SET LOCAL ROLE relay_worker`.execute(trx);
    await sql`SELECT set_config('relay.workspace_id', '*', true)`.execute(trx);
    const jobs = createRepositories(trx).jobs;
    if (kind === 'claimBatch') return jobs.claimBatch('w-co', 30_000, 4, []);
    const c =
      kind === 'claimFair'
        ? await jobs.claimFair('w-co', 30_000, null, [])
        : kind === 'claimNext'
          ? await jobs.claimNext('w-co', 30_000, [])
          : await jobs.claimKeyed('w-co', 30_000, []);
    return c === null || c.kind !== 'claimed' ? [] : [c];
  });
}

it('REQ-719: every claim returns the run’s org with its workspace', async () => {
  for (const kind of ['claimNext', 'claimKeyed', 'claimFair', 'claimBatch'] as const) {
    const runId = await queue();
    const claimed = await claim(kind);
    expect(claimed, kind).toHaveLength(1);
    expect(claimed[0], kind).toMatchObject({
      lease: { runId },
      workspaceId: 'ws_co',
      orgId: 'org_co',
    });
  }
});
