import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import type { Kysely } from 'kysely';
import type { Database } from '../../../src/schema/tables.js';
import { LeaseLostError, type Lease } from '@relay/engine';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// The worker's unit of work names no workspace; the job's lease statement sets it (REQ-714).
const B = 'ws_wt_b';
let db: TestDatabase;
let pool: pg.Pool;
type WithExecutor = Repositories & { readonly ex: Kysely<Database> };
let uow: UnitOfWork<WithExecutor>;
let wfB: string;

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
  uow = createUnitOfWork(createDb(pool), (ex) => ({
    ...createRepositories(ex),
    ex,
  }));
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_wt_b', 'B')`);
  await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($1, 'org_wt_b', 'B')`, [
    B,
  ]);
  wfB = await insertWorkflow(db.pool, { workspaceId: B });
});
beforeEach(async () => {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

async function queueInB(): Promise<string> {
  const id = `run_${randomUUID().replaceAll('-', '')}`;
  await db.pool.query(
    `INSERT INTO runs (id, workspace_id, workflow_id, definition_snapshot, status, trigger_type,
                       input, trace_id)
     SELECT $1, $2, w.id, w.definition, 'queued', 'manual', '{}', $3 FROM workflows w
      WHERE w.id = $4`,
    [id, B, randomUUID().replaceAll('-', ''), wfB],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, workspace_id, state, run_at) VALUES ($1, $2, 'ready', now())`,
    [id, B],
  );
  return id;
}

describe('worker tenancy (REQ-714)', () => {
  it('REQ-714: the graded claim statement is unchanged and sets nothing; the first fence does', async () => {
    const runId = await queueInB();
    const seen = await uow.transaction(async (r) => {
      const c = await r.jobs.claimNext('w1', 30_000);
      const ws = await sql<{ ws: string | null }>`
        SELECT current_setting('relay.workspace_id', true) AS ws`.execute(r.ex);
      return { ok: true, lease: c?.lease, ws: ws.rows[0]?.ws ?? '' };
    });
    expect(seen.lease?.runId).toBe(runId);
    expect(seen.ws).toBe('');
    const lease = seen.lease;
    if (lease === undefined) throw new Error('nothing claimed');
    const fenced = await uow.transaction(async (r) => {
      await r.jobs.fence(lease);
      const ws = await sql<{ ws: string }>`
        SELECT current_setting('relay.workspace_id') AS ws`.execute(r.ex);
      return { ok: true, ws: ws.rows[0]?.ws };
    });
    expect(fenced.ws).toBe(B);
  });

  it('REQ-714: every checkpoint fence sets the workspace, so rows written without one land in the job workspace', async () => {
    const runId = await queueInB();
    const lease = await uow
      .transaction(async (r) => ({ ok: true, c: await r.jobs.claimNext('w1', 30_000) }))
      .then((x) => x.c?.lease);
    if (lease === undefined) throw new Error('nothing claimed');
    const ws = await uow.transaction(async (r) => {
      await r.jobs.fence(lease);
      const row = await sql<{ ws: string }>`
        SELECT current_setting('relay.workspace_id') AS ws`.execute(r.ex);
      await sql`INSERT INTO steps (run_id, step_seq, node_id, node_type, status)
                VALUES (${runId}, 1, 'done', 'notify', 'succeeded')`.execute(r.ex);
      return { ok: true, ws: row.rows[0]?.ws };
    });
    expect(ws.ws).toBe(B);
    const { rows } = await db.pool.query<{ workspace_id: string }>(
      'SELECT workspace_id FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(rows).toEqual([{ workspace_id: B }]);
  });

  it('REQ-714: the keyed claim and a lease release set the job workspace too', async () => {
    const runId = await queueInB();
    const seen = await uow.transaction(async (r) => {
      const c = await r.jobs.claimKeyed('w1', 30_000);
      const ws = await sql<{ ws: string }>`
        SELECT current_setting('relay.workspace_id') AS ws`.execute(r.ex);
      return { ok: true, c, ws: ws.rows[0]?.ws };
    });
    expect(seen.c).toMatchObject({ kind: 'claimed', lease: { runId } });
    expect(seen.ws).toBe(B);
    if (seen.c?.kind !== 'claimed') throw new Error('not claimed');
    const lease = seen.c.lease;
    const released = await uow.transaction(async (r) => {
      await r.jobs.release(lease, 0);
      const ws = await sql<{ ws: string }>`
        SELECT current_setting('relay.workspace_id') AS ws`.execute(r.ex);
      return { ok: true, ws: ws.rows[0]?.ws };
    });
    expect(released.ws).toBe(B);
  });

  it('REQ-714: a lost lease sets nothing and fails as before', async () => {
    const runId = await queueInB();
    const stale: Lease = {
      runId,
      leaseVersion: 99,
      owner: 'w1',
      leaseMs: 30_000,
      reclaimed: false,
    };
    const seen = await uow.transaction(async (r) => {
      const err = await r.jobs.fence(stale).then(
        () => null,
        (e: unknown) => e,
      );
      const ws = await sql<{ ws: string }>`
        SELECT current_setting('relay.workspace_id', true) AS ws`.execute(r.ex);
      return { ok: false, err, ws: ws.rows[0]?.ws ?? '' };
    });
    expect(seen.err).toBeInstanceOf(LeaseLostError);
    expect(seen.ws).toBe('');
  });

  it('REQ-714: the setting is transaction-local; the next transaction on the connection starts unset', async () => {
    const onePool = createPool(
      {
        connectionString: db.url,
        max: 1,
        applicationName: 'relay-worker:test',
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 15_000,
      },
      { onIdleClientError: () => undefined },
    );
    const single = createUnitOfWork(createDb(onePool), (ex) => ({
      ...createRepositories(ex),
      ex,
    }));
    await queueInB();
    await single.transaction(async (r) => ({ ok: true, c: await r.jobs.claimNext('w1', 30_000) }));
    const next = await single.transaction(async (r) => {
      const ws = await sql<{ ws: string }>`
        SELECT current_setting('relay.workspace_id', true) AS ws`.execute(r.ex);
      return { ok: true, ws: ws.rows[0]?.ws ?? '' };
    });
    await onePool.end();
    expect(next.ws).toBe('');
  });

  it('REQ-714: the batch claim spans workspaces and sets no workspace of its own', async () => {
    await queueInB();
    await queueInB();
    const seen = await uow.transaction(async (r) => {
      const claims = await r.jobs.claimBatch('batch', 30_000, 2);
      const ws = await sql<{ ws: string }>`
        SELECT current_setting('relay.workspace_id', true) AS ws`.execute(r.ex);
      return { ok: true, n: claims.length, ws: ws.rows[0]?.ws ?? '' };
    });
    expect(seen.n).toBe(2);
    expect(seen.ws).toBe('');
  });
});
