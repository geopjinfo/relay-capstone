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
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-382 (D-1763): why a due keyed job isn't claimed, read at request time.
let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let scoped: UnitOfWork<Repositories>;
let wf: string;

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
  uow = createUnitOfWork(createDb(pool), createRepositories);
  scoped = createUnitOfWork(createDb(pool), (ex) =>
    createRepositories(ex, { workspaceId: 'ws_elsewhere' }),
  );
  wf = await insertWorkflow(db.pool);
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

async function keyed(
  key: string | null,
  limit: number | null,
  state: 'ready' | 'leased' = 'ready',
  runAtOffsetMs = 0,
): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs });
  await db.pool.query(
    'UPDATE jobs SET concurrency_key = $2, concurrency_limit = $3 WHERE run_id = $1',
    [id, key, limit],
  );
  if (state === 'leased') {
    await db.pool.query(
      `UPDATE jobs SET state = 'leased', lease_owner = 'w-other',
              lease_expires_at = now() + interval '1 minute' WHERE run_id = $1`,
      [id],
    );
  }
  return id;
}

const reasonOf = (runId: string, on = uow) =>
  on.transaction(async (r) => ({ ok: true, reason: await r.jobs.waitReason(runId) }));

describe('wait reason (REQ-382)', () => {
  it('REQ-382: a due job whose key holds every lease its limit allows says so, with the count', async () => {
    await keyed('tenant=42', 3, 'leased');
    await keyed('tenant=42', 3, 'leased');
    await keyed('tenant=42', 3, 'leased');
    const waiting = await keyed('tenant=42', 3);
    expect((await reasonOf(waiting)).reason).toEqual({
      kind: 'concurrency_key',
      key: 'tenant=42',
      limit: 3,
      leased: 3,
    });
  });

  it('REQ-382: a key with room, an unkeyed job and a job not yet due have no reason', async () => {
    await keyed('tenant=7', 2, 'leased');
    expect((await reasonOf(await keyed('tenant=7', 2))).reason).toBeNull();
    expect((await reasonOf(await keyed(null, null))).reason).toBeNull();
    await keyed('tenant=8', 1, 'leased');
    expect((await reasonOf(await keyed('tenant=8', 1, 'ready', 60_000))).reason).toBeNull();
  });

  it('REQ-382: a job that holds the lease itself is not waiting', async () => {
    await keyed('tenant=9', 1, 'leased');
    const holder = await keyed('tenant=9', 1, 'leased');
    expect((await reasonOf(holder)).reason).toBeNull();
  });

  it('REQ-382: a parked or intake-held job behind a full key has no reason', async () => {
    await keyed('tenant=11', 1, 'leased');
    const parked = await keyed('tenant=11', 1);
    await db.pool.query(`UPDATE jobs SET state = 'parked' WHERE run_id = $1`, [parked]);
    expect((await reasonOf(parked)).reason).toBeNull();
    const held = await keyed('tenant=11', 1);
    await db.pool.query(
      `UPDATE jobs SET state = 'parked', intake_held_at = now() WHERE run_id = $1`,
      [held],
    );
    expect((await reasonOf(held)).reason).toBeNull();
  });

  it("REQ-382: another workspace's run is not found", async () => {
    const id = await keyed('tenant=10', 1);
    expect((await reasonOf(id, scoped)).reason).toBe('not_found');
    expect((await reasonOf('run_missing')).reason).toBe('not_found');
  });
});
