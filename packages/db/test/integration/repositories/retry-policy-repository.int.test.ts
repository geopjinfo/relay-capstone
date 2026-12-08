import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type NewRetryPolicy,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

function inTx<T>(fn: (r: Repositories) => Promise<T>): Promise<T> {
  return uow.transaction(async (r) => ({ ok: true, value: await fn(r) })).then((res) => res.value);
}

const policy = (maxAttempts: number): NewRetryPolicy => ({
  maxAttempts,
  baseMs: 200,
  capMs: 1000,
  retryOn: ['upstream_timeout'],
});

describe('retry policy repository', () => {
  it('REQ-584: appends versions, lists the newest per node and refuses a stale write', async () => {
    const wf = await insertWorkflow(db.pool);
    const v1 = await inTx((r) => r.retryPolicies.put(wf, 'call', 0, policy(2), 'usr_a'));
    expect(v1).toMatchObject({
      workflowId: wf,
      nodeId: 'call',
      version: 1,
      maxAttempts: 2,
      baseMs: 200,
      capMs: 1000,
      retryOn: ['upstream_timeout'],
      createdBy: 'usr_a',
    });
    expect(await inTx((r) => r.retryPolicies.put(wf, 'call', 1, policy(3), 'usr_b'))).toMatchObject(
      { version: 2, maxAttempts: 3 },
    );
    // Both writers read version 1; the second finds version 2 there and stores nothing.
    expect(await inTx((r) => r.retryPolicies.put(wf, 'call', 1, policy(4), 'usr_c'))).toBe(
      undefined,
    );
    await inTx((r) => r.retryPolicies.put(wf, 'other', 0, policy(5), 'usr_a'));
    const listed = await inTx((r) => r.retryPolicies.listCurrent(wf));
    expect(listed.map((p) => [p.nodeId, p.version, p.maxAttempts])).toEqual([
      ['call', 2, 3],
      ['other', 1, 5],
    ]);
  });

  it('REQ-584: a run follows the newest version created before it, never a later one', async () => {
    const wf = await insertWorkflow(db.pool, { status: 'published' });
    const early = await insertQueuedRun(db.pool, { workflowId: wf });
    expect(await inTx((r) => r.retryPolicies.pinnedFor(early, 'call'))).toBeNull();
    await inTx((r) => r.retryPolicies.put(wf, 'call', 0, policy(2), 'usr_a'));
    const middle = await insertQueuedRun(db.pool, { workflowId: wf });
    await inTx((r) => r.retryPolicies.put(wf, 'call', 1, policy(7), 'usr_a'));
    const late = await insertQueuedRun(db.pool, { workflowId: wf });

    expect(await inTx((r) => r.retryPolicies.pinnedFor(early, 'call'))).toBeNull();
    expect(await inTx((r) => r.retryPolicies.pinnedFor(middle, 'call'))).toMatchObject({
      version: 1,
      maxAttempts: 2,
    });
    expect(await inTx((r) => r.retryPolicies.pinnedFor(late, 'call'))).toMatchObject({
      version: 2,
      maxAttempts: 7,
    });
    expect(await inTx((r) => r.retryPolicies.pinnedFor(late, 'elsewhere'))).toBeNull();
  });

  it("REQ-584: a run never follows another workflow's policy for a node of the same id", async () => {
    const mine = await insertWorkflow(db.pool, { status: 'published' });
    const theirs = await insertWorkflow(db.pool, { status: 'published' });
    await inTx((r) => r.retryPolicies.put(theirs, 'call', 0, policy(9), 'usr_a'));
    const run = await insertQueuedRun(db.pool, { workflowId: mine });
    expect(await inTx((r) => r.retryPolicies.pinnedFor(run, 'call'))).toBeNull();
  });

  it('REQ-584: the table refuses attempts, backoff and codes outside the bounds', async () => {
    const wf = await insertWorkflow(db.pool);
    const insert = (cols: string) =>
      db.pool.query(
        `INSERT INTO retry_policies
           (workspace_id, workflow_id, node_id, version, max_attempts, base_ms, cap_ms, retry_on, created_by)
         VALUES ('ws_default', $1, 'n', 1, ${cols}, 'usr_a')`,
        [wf],
      );
    await expect(insert(`11, 100, 100, '{}'`)).rejects.toThrow(/check constraint/);
    await expect(insert(`0, 100, 100, '{}'`)).rejects.toThrow(/check constraint/);
    await expect(insert(`2, 60001, 900000, '{}'`)).rejects.toThrow(/check constraint/);
    await expect(insert(`2, 100, 100, '{upstream_http,upstream_http}'`)).rejects.toThrow(
      /check constraint/,
    );
    await expect(insert(`2, 99, 100, '{}'`)).rejects.toThrow(/check constraint/);
    await expect(insert(`2, 500, 400, '{}'`)).rejects.toThrow(/check constraint/);
    await expect(insert(`2, 100, 900001, '{}'`)).rejects.toThrow(/check constraint/);
    await expect(insert(`2, 100, 100, '{ai_output_invalid}'`)).rejects.toThrow(/check constraint/);
    await expect(
      insert(
        `10, 60000, 900000, '{connection_token_failed,secret_unavailable,upstream_http,upstream_network,upstream_timeout}'`,
      ),
    ).resolves.toBeDefined();
  });
});
