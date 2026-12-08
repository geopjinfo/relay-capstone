import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_SCOPE,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// REQ-385 (D-1699, D-1760): an intake hold parks a workflow's never-started runs; the claim
// statements never change, and a release readies them in their original order.

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
const statements: string[] = [];
let wf: string;
let other: string;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 6,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(
    createDb(pool, {
      log: (e) => {
        if (e.level === 'query') statements.push(e.query.sql);
      },
    }),
    (ex) => createRepositories(ex, DEFAULT_SCOPE),
  );
});
beforeEach(async () => {
  await db.pool.query(`UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL,
    intake_held_at = NULL`);
  await db.pool.query('DELETE FROM workflow_intake_holds');
  wf = await insertWorkflow(db.pool);
  other = await insertWorkflow(db.pool);
  statements.length = 0;
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

const tx = <T>(fn: (r: Repositories) => Promise<T>): Promise<T> =>
  uow.transaction(async (r) => ({ ok: true, v: await fn(r) })).then((x) => x.v);

const hold = (id = wf) =>
  tx(async (r) => {
    await r.intakeHolds.lockWorkflow(id);
    await r.intakeHolds.place(id, 'usr_ops', 'vendor outage');
    return r.intakeHolds.holdReady(id);
  });

const release = (id = wf, limit = 1_000) =>
  tx(async (r) => {
    await r.intakeHolds.lockWorkflow(id);
    await r.intakeHolds.remove(id);
    return r.intakeHolds.releaseBatch(id, limit);
  });

async function job(runId: string) {
  const { rows } = await db.pool.query<{
    state: string;
    held: boolean;
    released: boolean;
    run_at: Date;
    workspace_id: string;
  }>(
    `SELECT state, intake_held_at IS NOT NULL AS held, intake_released_at IS NOT NULL AS released,
            run_at, workspace_id FROM jobs WHERE run_id = $1`,
    [runId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no job for ${runId}`);
  return row;
}

const claim = () => tx((r) => r.jobs.claimNext('w1', 30_000));

/** A raw transaction on its own client, for the races. */
async function rawTx(): Promise<pg.PoolClient> {
  const c = await db.pool.connect();
  await c.query('BEGIN');
  return c;
}

/** Resolves once `pid` waits on a lock, so a race is set up before it is released. */
async function waitsOnLock(pid: number): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const { rows } = await db.pool.query<{ waiting: boolean }>(
      `SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = $1`,
      [pid],
    );
    if (rows[0]?.waiting === true) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`backend ${String(pid)} never waited on a lock`);
}

/** The pool's next backend pid, by running `fn` on a client whose pid we read first. */
async function apiPid(): Promise<number> {
  const { rows } = await db.pool.query<{ pid: number }>(
    `SELECT pid FROM pg_stat_activity WHERE application_name = 'relay-api:test'
       AND state <> 'idle' AND pid <> pg_backend_pid() ORDER BY backend_start DESC LIMIT 1`,
  );
  const pid = rows[0]?.pid;
  if (pid === undefined) throw new Error('no busy api backend');
  return pid;
}

async function pidWaiting(): Promise<number> {
  for (let i = 0; i < 200; i += 1) {
    try {
      const pid = await apiPid();
      await waitsOnLock(pid);
      return pid;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  throw new Error('no api backend waited on a lock');
}

describe('intake hold (REQ-385)', () => {
  it('REQ-385: a hold parks only the never-started ready runs of that workflow', async () => {
    const queued = await insertQueuedRun(db.pool, { workflowId: wf });
    const later = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: 60_000 });
    const elsewhere = await insertQueuedRun(db.pool, { workflowId: other });
    // Started once and released back to ready (a retry delay): not a never-started run.
    const started = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(`UPDATE jobs SET claims = 1 WHERE run_id = $1`, [started]);
    await db.pool.query(`UPDATE runs SET status = 'running', started_at = now() WHERE id = $1`, [
      started,
    ]);

    expect(await hold()).toBe(2);
    expect(await job(queued)).toMatchObject({ state: 'parked', held: true });
    expect(await job(later)).toMatchObject({ state: 'parked', held: true });
    expect(await job(elsewhere)).toMatchObject({ state: 'ready', held: false });
    expect(await job(started)).toMatchObject({ state: 'ready', held: false });
  });

  it('REQ-385: no claim takes a held job, and the claim statements never name the hold', async () => {
    await insertQueuedRun(db.pool, { workflowId: wf });
    await hold();
    statements.length = 0;
    expect(await claim()).toBeNull();
    expect(await tx((r) => r.jobs.claimBatch('w1', 30_000, 10))).toEqual([]);
    expect(statements.length).toBeGreaterThan(0);
    for (const s of statements) expect(s).not.toMatch(/intake/);
  });

  it('REQ-385: enqueue keeps v1 text; enqueueAtIntake writes the workspace and parks a held run', async () => {
    const plain = await insertQueuedRun(db.pool, { workflowId: wf });
    const held = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query('DELETE FROM jobs WHERE run_id = ANY($1)', [[plain, held]]);
    statements.length = 0;
    await tx((r) => r.jobs.enqueue(plain, 0));
    expect(statements.join('\n')).not.toMatch(/intake|workspace_id/);
    await tx((r) => r.jobs.enqueueAtIntake(held, 0, true));
    expect(await job(plain)).toMatchObject({ state: 'ready', held: false });
    expect(await job(held)).toMatchObject({
      state: 'parked',
      held: true,
      workspace_id: DEFAULT_SCOPE.workspaceId,
    });
  });

  it('REQ-385: a run a claimer leased while the hold waited on its job is left alone (claims = 0)', async () => {
    const run = await insertQueuedRun(db.pool, { workflowId: wf });
    // The claimer: leases the job, starts the run, then releases it back to ready (a delay),
    // all uncommitted while the hold's UPDATE waits on the job row.
    const claimer = await rawTx();
    await claimer.query(
      `UPDATE jobs SET state = 'leased', claims = claims + 1, lease_owner = 'w9',
         lease_expires_at = now() + interval '30 seconds' WHERE run_id = $1`,
      [run],
    );
    await claimer.query(`UPDATE runs SET status = 'running', started_at = now() WHERE id = $1`, [
      run,
    ]);
    await claimer.query(
      `UPDATE jobs SET state = 'ready', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = $1`,
      [run],
    );
    const placing = hold();
    await pidWaiting();
    await claimer.query('COMMIT');
    claimer.release();
    expect(await placing).toBe(0);
    expect(await job(run)).toMatchObject({ state: 'ready', held: false });
  });

  it('REQ-385: a trigger gated before the hold commits first and is then parked by it', async () => {
    const trigger = await rawTx();
    await trigger.query(`SELECT 1 FROM workflows WHERE id = $1 FOR KEY SHARE`, [wf]);
    const placing = hold();
    await pidWaiting();
    const run = await insertQueuedRunOn(trigger, wf);
    await trigger.query('COMMIT');
    trigger.release();
    expect(await placing).toBe(1);
    expect(await job(run)).toMatchObject({ state: 'parked', held: true });
  });

  it('REQ-385: a trigger gated while the hold is being placed waits, then sees it', async () => {
    const holder = await rawTx();
    await holder.query(`SELECT 1 FROM workflows WHERE id = $1 FOR UPDATE`, [wf]);
    await holder.query(
      `INSERT INTO workflow_intake_holds (workspace_id, workflow_id, held_by) VALUES ($1, $2, 'usr_ops')`,
      [DEFAULT_SCOPE.workspaceId, wf],
    );
    const gate = tx((r) => r.intakeHolds.admission(wf, 10));
    await pidWaiting();
    await holder.query('COMMIT');
    holder.release();
    expect(await gate).toEqual({ found: true, held: true, heldRuns: 0 });
  });

  it('REQ-385: release readies held runs oldest first, keeps run_at and stamps the release', async () => {
    const a = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -3_000 });
    const b = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -2_000 });
    const c = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -1_000 });
    const before = await job(a);
    await hold();
    expect(await tx((r) => r.intakeHolds.countHeld(wf, 10))).toBe(3);
    expect(await tx((r) => r.intakeHolds.countHeld(wf, 2))).toBe(2);

    expect(await release(wf, 2)).toEqual({ selected: 2, released: 2 });
    expect(await job(a)).toMatchObject({ state: 'ready', held: false, released: true });
    expect((await job(a)).run_at).toEqual(before.run_at);
    expect(await job(b)).toMatchObject({ state: 'ready', held: false });
    expect(await job(c)).toMatchObject({ state: 'parked', held: true });
    expect(await tx((r) => r.intakeHolds.releaseBatch(wf, 2))).toEqual({
      selected: 1,
      released: 1,
    });
    expect(await tx((r) => r.intakeHolds.releaseBatch(wf, 2))).toEqual({
      selected: 0,
      released: 0,
    });
    expect((await claim())?.lease.runId).toBe(a);
  });

  it('REQ-385: a held run cancelled before release ends done and is skipped by the release', async () => {
    const run = await insertQueuedRun(db.pool, { workflowId: wf });
    await hold();
    expect(await tx((r) => r.jobs.endUnleased(run))).toBe(true);
    expect(await job(run)).toMatchObject({ state: 'done', held: true });
    expect(await tx((r) => r.intakeHolds.countHeld(wf, 10))).toBe(0);
    expect(await release()).toEqual({ selected: 0, released: 0 });
  });

  it('REQ-385: the check refuses a held job that is ready or leased', async () => {
    const run = await insertQueuedRun(db.pool, { workflowId: wf });
    await expect(
      db.pool.query(`UPDATE jobs SET intake_held_at = now() WHERE run_id = $1`, [run]),
    ).rejects.toThrow(/jobs_intake_hold_check/);
  });

  it('REQ-385: relay_intake_holds_exist sees a hold row or a held run left without one', async () => {
    const any = () => tx((r) => r.intakeHolds.anyExist());
    expect(await any()).toBe(false);
    await insertQueuedRun(db.pool, { workflowId: wf });
    await hold();
    expect(await any()).toBe(true);
    await db.pool.query('DELETE FROM workflow_intake_holds');
    expect(await any()).toBe(true);
    await release();
    // Released but not yet started: still reported, since only the flag-on TTL counts from release.
    expect(await any()).toBe(true);
    await db.pool.query(`UPDATE jobs SET state = 'done' WHERE intake_released_at IS NOT NULL`);
    expect(await any()).toBe(false);
  });

  it('REQ-385: with the flag on, the queue TTL skips held runs and restarts at release', async () => {
    const run = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(`UPDATE runs SET created_at = now() - interval '2 hours' WHERE id = $1`, [
      run,
    ]);
    await hold();
    const over = (intakeHold: boolean) =>
      tx((r) =>
        r.runs.overLimits({
          queueTtlSeconds: 3_600,
          limit: 10,
          ...(intakeHold ? { intakeHold: true } : {}),
        }),
      ).then((rows) => rows.map((x) => x.runId));
    expect(await over(true)).not.toContain(run);
    // Flag off keeps v1's statement, which would expire it.
    expect(await over(false)).toContain(run);
    await release();
    expect(await over(true)).not.toContain(run);
    await db.pool.query(
      `UPDATE jobs SET intake_released_at = now() - interval '2 hours' WHERE run_id = $1`,
      [run],
    );
    expect(await over(true)).toContain(run);
  });
});

async function insertQueuedRunOn(client: pg.PoolClient, workflowId: string): Promise<string> {
  const id = `run_${crypto.randomUUID()}`;
  await client.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id)
     SELECT $1, w.id, w.definition, 'queued', 'manual', '{}', $3 FROM workflows w WHERE w.id = $2`,
    [id, workflowId, crypto.randomUUID().replaceAll('-', '')],
  );
  await client.query(`INSERT INTO jobs (run_id, state) VALUES ($1, 'ready')`, [id]);
  return id;
}
