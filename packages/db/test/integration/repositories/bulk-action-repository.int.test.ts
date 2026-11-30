import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_SCOPE,
  type NewBulkAction,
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
      applicationName: 'relay-api',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), (ex) => createRepositories(ex, DEFAULT_SCOPE));
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

/** A run of `workflowId` in `status`, created at `at`. */
async function run(workflowId: string, status: string, at: string): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId });
  await db.pool.query(
    `UPDATE runs SET status = $2, created_at = $3::timestamptz,
       finished_at = CASE WHEN $2 IN ('succeeded', 'failed', 'cancelled') THEN now() END
     WHERE id = $1`,
    [id, status, at],
  );
  return id;
}

const SOURCE = {
  actorType: 'user',
  actorId: 'usr_1',
  channel: 'console',
  requestId: 'req-1',
  traceId: null,
} as const;

function bulk(workflowId: string, overrides: Partial<NewBulkAction> = {}): NewBulkAction {
  return {
    id: `bulk_${randomUUID()}`,
    action: 'rerun',
    filter: { workflowId },
    filterJson: { workflowId },
    version: 'original',
    eligible: ['succeeded', 'failed', 'cancelled'],
    maxRuns: 100,
    source: SOURCE,
    ...overrides,
  };
}

/** Ends whatever bulk action is active, so each test starts with the workspace free. */
async function clearActive(): Promise<void> {
  await db.pool.query(
    `UPDATE bulk_actions SET status = 'stopped', finished_at = now()
     WHERE status IN ('queued', 'running')`,
  );
}

const tx = <T>(fn: (r: Repositories) => Promise<T>): Promise<T> =>
  uow
    .transaction(async (r) => ({ ok: true as const, value: await fn(r) }))
    .then((res) => res.value);

describe('bulk action repository', () => {
  it('REQ-232: freezes the matching runs of the eligible statuses, oldest first', async () => {
    await clearActive();
    const wf = await insertWorkflow(db.pool);
    const other = await insertWorkflow(db.pool);
    const second = await run(wf, 'failed', '2026-11-02T00:00:00Z');
    const first = await run(wf, 'succeeded', '2026-11-01T00:00:00Z');
    await run(wf, 'running', '2026-11-03T00:00:00Z');
    await run(other, 'failed', '2026-11-01T00:00:00Z');
    const a = bulk(wf);
    expect(await tx((r) => r.bulkActions.create(a))).toEqual({ kind: 'created', total: 2 });
    const items = await db.pool.query<{ run_id: string; seq: number }>(
      'SELECT run_id, seq FROM bulk_action_runs WHERE bulk_action_id = $1 ORDER BY seq',
      [a.id],
    );
    expect(items.rows).toEqual([
      { run_id: first, seq: 0 },
      { run_id: second, seq: 1 },
    ]);
    // A run that fails later is not picked up: the set was frozen at the request.
    await run(wf, 'failed', '2026-11-04T00:00:00Z');
    const got = await tx((r) => r.bulkActions.get(a.id));
    expect(got).toMatchObject({
      action: 'rerun',
      status: 'queued',
      total: 2,
      filter: { workflowId: wf },
      counts: { pending: 2, done: 0, skipped: 0, failed: 0 },
    });
  });

  it('REQ-232: refuses a second active action and a filter that matches too many', async () => {
    await clearActive();
    const wf = await insertWorkflow(db.pool);
    for (const at of ['2026-11-01T00:00:00Z', '2026-11-01T00:00:01Z', '2026-11-01T00:00:02Z'])
      await run(wf, 'failed', at);
    // Too many: the caller rolls back, so nothing stays.
    const big = bulk(wf, { maxRuns: 2 });
    const refused = await uow.transaction(async (r) => {
      const out = await r.bulkActions.create(big);
      return out.kind === 'created'
        ? { ok: true as const, out }
        : { ok: false as const, error: { code: out.kind, message: out.kind } };
    });
    expect(refused).toMatchObject({ ok: false, error: { code: 'too_many' } });
    expect(await tx((r) => r.bulkActions.get(big.id))).toBeNull();

    const one = bulk(wf);
    expect(await tx((r) => r.bulkActions.create(one))).toEqual({ kind: 'created', total: 3 });
    expect(await tx((r) => r.bulkActions.create(bulk(wf)))).toEqual({ kind: 'active' });
    // Stopping it frees the workspace and skips what was left.
    expect(await tx((r) => r.bulkActions.stop(one.id))).toEqual({ stopped: true });
    expect(await tx((r) => r.bulkActions.get(one.id))).toMatchObject({
      status: 'stopped',
      counts: { pending: 0, skipped: 3 },
    });
    expect(await tx((r) => r.bulkActions.stop(one.id))).toEqual({ stopped: false });
    expect(await tx((r) => r.bulkActions.stop('bulk_missing'))).toBeNull();
    expect(await tx((r) => r.bulkActions.create(bulk(wf)))).toMatchObject({ kind: 'created' });
  });

  it('REQ-232: an action that matches nothing is done at once and holds nothing', async () => {
    await clearActive();
    const wf = await insertWorkflow(db.pool);
    const a = bulk(wf);
    expect(await tx((r) => r.bulkActions.create(a))).toEqual({ kind: 'created', total: 0 });
    expect(await tx((r) => r.bulkActions.get(a.id))).toMatchObject({ status: 'done', total: 0 });
    expect(await tx((r) => r.bulkActions.create(bulk(wf)))).toMatchObject({ kind: 'created' });
  });

  it('REQ-232: two processors claim different items, and finishing the last one drains the action', async () => {
    await clearActive();
    const wf = await insertWorkflow(db.pool);
    await run(wf, 'running', '2026-11-01T00:00:00Z');
    await run(wf, 'queued', '2026-11-01T00:00:01Z');
    const a = bulk(wf, { action: 'cancel', version: null, eligible: ['queued', 'running'] });
    await tx((r) => r.bulkActions.create(a));

    // The first claim holds its item until commit; a concurrent claim skips it.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstClaimed: (id: string) => void = () => undefined;
    const claimedFirst = new Promise<string>((resolve) => {
      firstClaimed = resolve;
    });
    const first = tx(async (r) => {
      const item = await r.bulkActions.claimNext();
      if (item === null) throw new Error('nothing claimed');
      firstClaimed(item.runId);
      await held;
      await r.bulkActions.finishItem(item.bulkActionId, item.runId, { outcome: 'done' });
      return item;
    });
    const firstRun = await claimedFirst;
    const second = await tx(async (r) => {
      const item = await r.bulkActions.claimNext();
      if (item === null) throw new Error('nothing claimed');
      await r.bulkActions.finishItem(item.bulkActionId, item.runId, {
        outcome: 'skipped',
        code: 'run_already_terminal',
      });
      return item;
    });
    expect(second.runId).not.toBe(firstRun);
    expect(second).toMatchObject({ bulkActionId: a.id, action: 'cancel', source: SOURCE });
    release();
    await first;

    expect(await tx((r) => r.bulkActions.claimNext())).toBeNull();
    expect(await tx((r) => r.bulkActions.get(a.id))).toMatchObject({ status: 'running' });
    expect(await tx((r) => r.bulkActions.finishDrained())).toBe(1);
    expect(await tx((r) => r.bulkActions.get(a.id))).toMatchObject({
      status: 'done',
      counts: { pending: 0, done: 1, skipped: 1 },
    });
  });

  it('REQ-232: counts attempts and holds a retried item back, and an item finishes once', async () => {
    await clearActive();
    const wf = await insertWorkflow(db.pool);
    const id = await run(wf, 'failed', '2026-11-01T00:00:00Z');
    const a = bulk(wf);
    await tx((r) => r.bulkActions.create(a));
    expect(await tx((r) => r.bulkActions.bumpAttempts(a.id, id, 60))).toBe(1);
    // Held back: not claimed again until its retry time.
    expect(await tx((r) => r.bulkActions.claimNext())).toBeNull();
    expect(await tx((r) => r.bulkActions.bumpAttempts(a.id, id, 0))).toBe(2);
    expect(await tx((r) => r.bulkActions.claimNext())).toMatchObject({ runId: id, attempts: 2 });
    expect(
      await tx((r) => r.bulkActions.finishItem(a.id, id, { outcome: 'done', newRunId: 'run_x' })),
    ).toBe(true);
    expect(await tx((r) => r.bulkActions.finishItem(a.id, id, { outcome: 'failed' }))).toBe(false);
    // A finished item is not counted again.
    expect(await tx((r) => r.bulkActions.bumpAttempts(a.id, id, 0))).toBeNull();
    const row = await db.pool.query<{ outcome: string; new_run_id: string; attempts: number }>(
      'SELECT outcome, new_run_id, attempts FROM bulk_action_runs WHERE bulk_action_id = $1',
      [a.id],
    );
    expect(row.rows).toEqual([{ outcome: 'done', new_run_id: 'run_x', attempts: 2 }]);
  });
});
