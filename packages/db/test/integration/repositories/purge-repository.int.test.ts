import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createPurgeRepository,
  createUnitOfWork,
  DEFAULT_SCOPE,
  type PurgeRepository,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let purgePool: pg.Pool;
let uow: UnitOfWork<{ readonly purge: PurgeRepository }>;

beforeAll(async () => {
  db = await createTestDatabase();
  // A connection that acts as relay_purge, as a deployment's purge login would (REQ-218).
  const url = new URL(db.url);
  url.searchParams.set('options', '-c role=relay_purge');
  purgePool = createPool(
    {
      connectionString: url.toString(),
      max: 2,
      applicationName: 'relay-purge',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(purgePool), (ex) => ({
    purge: createPurgeRepository(ex, DEFAULT_SCOPE),
  }));
});
afterAll(async () => {
  await purgePool.end();
  await db.drop();
});

const batch = (days: number, limit: number) =>
  uow
    .transaction(async ({ purge }) => ({
      ok: true as const,
      value: await purge.purgeBatch(days, limit),
    }))
    .then((r) => r.value);

/** A run of `wf` in `status`, finished `daysAgo` days ago (live runs have no finish time). */
async function run(wf: string, status: string, daysAgo: number): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: wf });
  await db.pool.query(
    `UPDATE runs SET status = $2,
       finished_at = CASE WHEN $2 IN ('succeeded', 'failed', 'cancelled')
                          THEN now() - make_interval(days => $3) END
     WHERE id = $1`,
    [id, status, daysAgo],
  );
  if (['succeeded', 'failed', 'cancelled'].includes(status))
    await db.pool.query(`UPDATE jobs SET state = 'done' WHERE run_id = $1`, [id]);
  return id;
}

async function exists(id: string): Promise<boolean> {
  const r = await db.pool.query('SELECT 1 FROM runs WHERE id = $1', [id]);
  return r.rowCount === 1;
}

/** Removes every run and consumer, so each test sees only its own. */
async function clear(): Promise<void> {
  await db.pool.query('DELETE FROM run_event_cursors');
  await db.pool.query(`DELETE FROM runs`);
}

describe('purge repository (REQ-267)', () => {
  it('REQ-267: deletes finished runs older than the retention, oldest first, with their rows; keeps the rest', async () => {
    await clear();
    const wf = await insertWorkflow(db.pool);
    const oldest = await run(wf, 'failed', 40);
    const old = await run(wf, 'succeeded', 31);
    const recent = await run(wf, 'cancelled', 5);
    const live = await run(wf, 'running', 0);
    await db.pool.query(`UPDATE runs SET created_at = now() - interval '90 days' WHERE id = $1`, [
      live,
    ]);
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
       VALUES ($1, 1, 'a', 'notify', 'succeeded', 'ws_default')`,
      [oldest],
    );
    expect(await batch(30, 1)).toEqual({ purged: 1, held: 0, full: true });
    expect(await exists(oldest)).toBe(false);
    expect(await exists(old)).toBe(true);
    expect(await batch(30, 10)).toEqual({ purged: 1, held: 0, full: false });
    expect(await exists(old)).toBe(false);
    expect(await exists(recent)).toBe(true);
    expect(await exists(live)).toBe(true);
    const leftovers = await db.pool.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM steps WHERE run_id = $1)
            + (SELECT count(*) FROM jobs WHERE run_id = ANY($2)) AS n`,
      [oldest, [oldest, old]],
    );
    expect(Number(leftovers.rows[0]?.n)).toBe(0);
    expect(await batch(30, 10)).toEqual({ purged: 0, held: 0, full: false });
  });

  it('REQ-267: skips a run whose job another transaction holds, and one with a live re-run', async () => {
    await clear();
    const wf = await insertWorkflow(db.pool);
    const held = await run(wf, 'failed', 40);
    const parent = await run(wf, 'failed', 40);
    const child = await run(wf, 'queued', 0);
    await db.pool.query('UPDATE runs SET rerun_of = $2 WHERE id = $1', [child, parent]);
    const free = await run(wf, 'failed', 40);
    const other = await db.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM jobs WHERE run_id = $1 FOR UPDATE', [held]);
      // Not waited on: the batch moves past it and the next pass tries again.
      expect(await batch(30, 10)).toEqual({ purged: 1, held: 1, full: false });
      await other.query('ROLLBACK');
    } finally {
      other.release();
    }
    expect(await exists(free)).toBe(false);
    expect(await exists(parent)).toBe(true);
    expect(await batch(30, 10)).toEqual({ purged: 1, held: 0, full: false });
    expect(await exists(held)).toBe(false);
    // Once the re-run finishes, its original goes too.
    await db.pool.query(`UPDATE runs SET status = 'succeeded', finished_at = now() WHERE id = $1`, [
      child,
    ]);
    expect(await batch(30, 10)).toEqual({ purged: 1, held: 0, full: false });
    expect(await exists(parent)).toBe(false);
  });

  it('REQ-267: keeps a run whose change feed events a consumer has not passed yet', async () => {
    await clear();
    const wf = await insertWorkflow(db.pool);
    const id = await run(wf, 'failed', 40);
    // A consumer whose cursor is before this run's events.
    await db.pool.query(
      `INSERT INTO run_event_cursors (name, xact_id, event_id) VALUES ('hooks', '0', 0)`,
    );
    expect(await batch(30, 10)).toEqual({ purged: 0, held: 1, full: false });
    expect(await exists(id)).toBe(true);
    // The consumer catches up past every event.
    await db.pool.query(
      `UPDATE run_event_cursors SET (xact_id, event_id) =
         (SELECT xact_id, id FROM run_events ORDER BY xact_id DESC, id DESC LIMIT 1)`,
    );
    expect(await batch(30, 10)).toEqual({ purged: 1, held: 0, full: false });
  });

  it('REQ-267: touches only its own workspace', async () => {
    await clear();
    const wf = await insertWorkflow(db.pool);
    const id = await run(wf, 'failed', 40);
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_purge_other', 'org_default', 'o')
       ON CONFLICT DO NOTHING`,
    );
    const otherUow = createUnitOfWork(createDb(purgePool), (ex) => ({
      purge: createPurgeRepository(ex, { workspaceId: 'ws_purge_other' }),
    }));
    const res = await otherUow.transaction(async ({ purge }) => ({
      ok: true as const,
      value: await purge.purgeBatch(30, 10),
    }));
    expect(res.value).toEqual({ purged: 0, held: 0, full: false });
    expect(await exists(id)).toBe(true);
  });

  it('REQ-267: the lock function returns only finished runs of the workspace, re-checks re-runs, and locks a run with no job', async () => {
    await clear();
    const wf = await insertWorkflow(db.pool);
    const done = await run(wf, 'failed', 40);
    const live = await run(wf, 'running', 0);
    const nojob = await run(wf, 'succeeded', 40);
    await db.pool.query('DELETE FROM jobs WHERE run_id = $1', [nojob]);
    // A re-run that committed after the scan, before the lock (D-328).
    const parent = await run(wf, 'failed', 40);
    const child = await run(wf, 'queued', 0);
    await db.pool.query('UPDATE runs SET rerun_of = $2 WHERE id = $1', [child, parent]);
    const lock = async (ws: string, ids: string[]): Promise<string[]> => {
      const c = await purgePool.connect();
      try {
        await c.query('BEGIN');
        const r = await c.query<{ id: string }>('SELECT relay_purge_lock($1, $2) AS id', [ws, ids]);
        await c.query('ROLLBACK');
        return r.rows.map((x) => x.id).sort();
      } finally {
        c.release();
      }
    };
    expect(await lock('ws_default', [done, live, nojob, parent])).toEqual([done, nojob].sort());
    expect(await lock('ws_purge_other', [done, nojob])).toEqual([]);
  });

  it('REQ-267: skips a run a re-run in flight holds, so the re-run never loses its original', async () => {
    await clear();
    const wf = await insertWorkflow(db.pool);
    const id = await run(wf, 'failed', 40);
    const other = await db.pool.connect();
    try {
      await other.query('BEGIN');
      // What rerunIn takes before it inserts the new run (REQ-230).
      await other.query('SELECT 1 FROM runs WHERE id = $1 FOR KEY SHARE', [id]);
      expect(await batch(30, 10)).toEqual({ purged: 0, held: 1, full: false });
      await other.query('ROLLBACK');
    } finally {
      other.release();
    }
    expect(await batch(30, 10)).toEqual({ purged: 1, held: 0, full: false });
  });

  it('REQ-267: erasure deletes finished runs whatever their age or unread events, and leaves live or held ones', async () => {
    await clear();
    const wf = await insertWorkflow(db.pool);
    const fresh = await run(wf, 'succeeded', 0);
    const live = await run(wf, 'running', 0);
    const held = await run(wf, 'failed', 0);
    // A consumer behind every event: retention would keep these, an erasure does not.
    await db.pool.query(
      `INSERT INTO run_event_cursors (name, xact_id, event_id) VALUES ('hooks', '0', 0)`,
    );
    const other = await db.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM jobs WHERE run_id = $1 FOR UPDATE', [held]);
      const erased = await uow
        .transaction(async ({ purge }) => ({
          ok: true as const,
          value: await purge.eraseRuns([fresh, live, held, 'run_missing']),
        }))
        .then((r) => r.value);
      expect(erased).toEqual([fresh]);
      await other.query('ROLLBACK');
    } finally {
      other.release();
    }
    expect(await exists(fresh)).toBe(false);
    expect(await exists(live)).toBe(true);
    expect(await exists(held)).toBe(true);
  });

  it('REQ-267: finds the runs that mention a subject in any stored column, live ones counted apart', async () => {
    await clear();
    const wf = await insertWorkflow(db.pool);
    const inInput = await run(wf, 'failed', 3);
    await db.pool.query(`UPDATE runs SET input = $2 WHERE id = $1`, [
      inInput,
      JSON.stringify({ customer_email: 'Lena@Example.com' }),
    ]);
    const inStep = await run(wf, 'succeeded', 2);
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id, attempts)
       VALUES ($1, 1, 'a', 'ai', 'succeeded', 'ws_default', $2)`,
      [inStep, JSON.stringify([{ response: 'reply to lena@example.com' }])],
    );
    const inComment = await run(wf, 'succeeded', 1);
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
       VALUES ($1, 1, 'gate', 'approval', 'succeeded', 'ws_default')`,
      [inComment],
    );
    await db.pool.query(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message, status, decided_by,
                              decided_at, comment)
       VALUES ('apr_subject', $1, 'gate', 1, 'm', 'approved', 'u', now(), 'asked LENA@example.com')`,
      [inComment],
    );
    const liveOne = await run(wf, 'running', 0);
    await db.pool.query(`UPDATE runs SET input = $2 WHERE id = $1`, [
      liveOne,
      JSON.stringify({ email: 'lena@example.com' }),
    ]);
    const unrelated = await run(wf, 'failed', 5);
    const find = (subject: string, limit: number) =>
      uow
        .transaction(async ({ purge }) => ({
          ok: true as const,
          value: await purge.findBySubject(subject, limit),
        }))
        .then((r) => r.value);
    expect(await find('lena@example.com', 10)).toEqual({
      finished: [inInput, inStep, inComment],
      live: 1,
    });
    expect(await find('LENA@EXAMPLE.COM', 2)).toEqual({ finished: [inInput, inStep], live: 1 });
    expect(await find('nobody@example.com', 10)).toEqual({ finished: [], live: 0 });
    expect(await exists(unrelated)).toBe(true);
    await expect(find('', 10)).rejects.toThrow(/subject/);
  });

  it('REQ-267: erasure never reaches another workspace, and folds case in SQL, accents included', async () => {
    await clear();
    const wf = await insertWorkflow(db.pool);
    const id = await run(wf, 'failed', 1);
    await db.pool.query(`UPDATE runs SET input = $2 WHERE id = $1`, [
      id,
      JSON.stringify({ email: 'JOSÉ@Example.de' }),
    ]);
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_purge_other', 'org_default', 'o')
       ON CONFLICT DO NOTHING`,
    );
    const otherUow = createUnitOfWork(createDb(purgePool), (ex) => ({
      purge: createPurgeRepository(ex, { workspaceId: 'ws_purge_other' }),
    }));
    const elsewhere = await otherUow.transaction(async ({ purge }) => ({
      ok: true as const,
      value: {
        status: await purge.runStatus(id),
        found: await purge.findBySubject('josé@example.de', 10),
        erased: await purge.eraseRuns([id]),
      },
    }));
    expect(elsewhere.value).toEqual({ status: null, found: { finished: [], live: 0 }, erased: [] });
    expect(await exists(id)).toBe(true);
    const here = await uow.transaction(async ({ purge }) => ({
      ok: true as const,
      value: await purge.findBySubject('josé@example.de', 10),
    }));
    expect(here.value).toEqual({ finished: [id], live: 0 });
  });

  it('REQ-267: refuses a retention or batch that is not a positive integer', async () => {
    await expect(batch(0, 10)).rejects.toThrow(/olderThanDays/);
    await expect(batch(30, 0)).rejects.toThrow(/limit/);
  });
});
