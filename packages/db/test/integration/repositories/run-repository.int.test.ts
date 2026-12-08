import { randomUUID } from 'node:crypto';
import type { WorkflowDefinition } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type NewRun,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { readJob, readRun } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 2,
      applicationName: 'relay-api',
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

let seq = 0;
async function publishedWorkflow(): Promise<WorkflowDefinition> {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_runs_${String(seq)}`,
    name: 'Runs',
    trigger: { type: 'manual' },
    entry: 'first',
    limits: { max_steps: 3 },
    nodes: [{ id: 'first', type: 'notify', params: { channel: 'chat', to: '#t', message: 'm' } }],
  };
  await uow.transaction(async (r) => {
    await r.workflows.insertPublishedIfAbsent(def);
    return { ok: true };
  });
  return def;
}

function newRun(def: WorkflowDefinition, overrides: Partial<NewRun> = {}): NewRun {
  return {
    runId: `run_${randomUUID()}`,
    workflowId: def.id,
    snapshot: def,
    workflowVersion: 1,
    triggerType: 'manual',
    input: { order_id: 'ord_1001', nested: { list: [1, 2] } },
    traceId: randomUUID().replaceAll('-', ''),
    traceParent: null,
    ...overrides,
  };
}

/** The trigger's transaction: the run and its job commit together or not at all (SAD 9a). */
const trigger = (run: NewRun) =>
  uow.transaction(async (r) => {
    const outcome = await r.runs.createQueued(run);
    if (outcome.kind !== 'created') return { ok: false, outcome };
    await r.jobs.enqueue(run.runId);
    return { ok: true, outcome };
  });

describe('run repository', () => {
  it('REQ-006: a trigger writes a queued run at its entry node and a ready job, nothing else', async () => {
    const def = await publishedWorkflow();
    const run = newRun(def);
    const { outcome } = await trigger(run);
    expect(outcome).toMatchObject({
      kind: 'created',
      run: {
        id: run.runId,
        status: 'queued',
        currentNodeId: 'first',
        stepsExecuted: 0,
        reclaimCount: 0,
        input: run.input,
        startedAt: null,
        finishedAt: null,
      },
    });
    expect(await readJob(db.pool, run.runId)).toMatchObject({
      state: 'ready',
      leaseVersion: 0,
      claims: 0,
    });
    const steps = await db.pool.query('SELECT 1 FROM steps WHERE run_id = $1', [run.runId]);
    expect(steps.rowCount).toBe(0);
  });

  it('REQ-004: the run keeps its snapshot after the workflow is edited and republished', async () => {
    const def = await publishedWorkflow();
    const run = newRun(def);
    await trigger(run);
    const edited = { ...def, name: 'Edited', limits: { max_steps: 99 } };
    await uow.transaction(async (r) => {
      await r.workflows.update(def.id, edited);
      await r.workflows.publish(def.id, edited);
      return { ok: true };
    });
    const loaded = await uow.transaction(async (r) => ({
      ok: true,
      run: await r.runs.load(run.runId),
    }));
    expect(loaded.run?.snapshot).toEqual(def);
  });

  it('REQ-002: a run is refused for a draft, and reported changed when the definition moved since the caller read it', async () => {
    const def = await publishedWorkflow();
    await uow.transaction(async (r) => {
      await r.workflows.update(def.id, { ...def, name: 'Now a draft' });
      return { ok: true };
    });
    const run = newRun(def);
    expect((await trigger(run)).outcome).toEqual({ kind: 'not_published' });
    const other = await publishedWorkflow();
    // A version that doesn't serve (REQ-220): a publish landed after the caller read.
    const stale = newRun(other, { workflowVersion: 2 });
    expect((await trigger(stale)).outcome).toEqual({ kind: 'changed' });
    const rows = await db.pool.query('SELECT 1 FROM runs WHERE id = ANY($1)', [
      [run.runId, stale.runId],
    ]);
    expect(rows.rowCount).toBe(0);
  });

  it('REQ-005: the same trigger twice makes two runs, each with its own job', async () => {
    const def = await publishedWorkflow();
    const a = newRun(def);
    const b = newRun(def, { triggerType: 'webhook' });
    await trigger(a);
    await trigger(b);
    for (const id of [a.runId, b.runId]) expect((await readJob(db.pool, id)).state).toBe('ready');
  });

  it('load returns null for an unknown run', async () => {
    const loaded = await uow.transaction(async (r) => ({
      ok: true,
      run: await r.runs.load('run_missing'),
    }));
    expect(loaded.run).toBeNull();
  });
  it('REQ-059: requestCancel sets the flag once, keeps the first time, and refuses a terminal or unknown run', async () => {
    const def = await publishedWorkflow();
    const run = newRun(def);
    await trigger(run);
    const ask = () =>
      uow.transaction(async (r) => {
        await r.jobs.lockForUpdate(run.runId);
        return { ok: true, out: await r.runs.requestCancel(run.runId) };
      });
    expect((await ask()).out).toBe('requested');
    const first = await db.pool.query<{ t: Date }>(
      'SELECT cancel_requested_at AS t FROM runs WHERE id = $1',
      [run.runId],
    );
    await new Promise((res) => setTimeout(res, 10));
    expect((await ask()).out).toBe('requested');
    const second = await db.pool.query<{ t: Date }>(
      'SELECT cancel_requested_at AS t FROM runs WHERE id = $1',
      [run.runId],
    );
    expect(second.rows[0]?.t).toEqual(first.rows[0]?.t);
    await db.pool.query(`UPDATE runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [
      run.runId,
    ]);
    expect((await ask()).out).toBe('terminal');
    const missing = await uow.transaction(async (r) => ({
      ok: true,
      out: await r.runs.requestCancel('run_missing'),
    }));
    expect(missing.out).toBe('not_found');
  });

  it('REQ-234: requestCancel keeps the first request reason, and a person cancel has none', async () => {
    const def = await publishedWorkflow();
    const limited = newRun(def);
    const person = newRun(def);
    await trigger(limited);
    await trigger(person);
    const ask = (runId: string, reason?: 'run_timeout' | 'queue_ttl_expired') =>
      uow.transaction(async (r) => ({ ok: true, out: await r.runs.requestCancel(runId, reason) }));
    await ask(limited.runId, 'queue_ttl_expired');
    // A second request, a person's or another limit's, changes neither the time nor the reason.
    await ask(limited.runId);
    await ask(limited.runId, 'run_timeout');
    await ask(person.runId);
    await ask(person.runId, 'run_timeout');
    const reasons = await db.pool.query<{ id: string; r: string | null }>(
      'SELECT id, cancel_reason AS r FROM runs WHERE id = ANY($1)',
      [[limited.runId, person.runId]],
    );
    const by = new Map(reasons.rows.map((x) => [x.id, x.r]));
    expect(by.get(limited.runId)).toBe('queue_ttl_expired');
    expect(by.get(person.runId)).toBeNull();
    await expect(
      db.pool.query(`UPDATE runs SET cancel_reason = 'bored' WHERE id = $1`, [person.runId]),
    ).rejects.toThrow(/check constraint/);
  });

  it('REQ-234: overLimits finds live runs past their timeout or the queue TTL, oldest first', async () => {
    // Only this test's runs are live.
    await db.pool.query(
      `UPDATE runs SET status = 'cancelled', finished_at = now() WHERE status IN ('queued', 'running', 'waiting_approval')`,
    );
    const def = await publishedWorkflow();
    const timed = { ...def, limits: { max_steps: 3, timeout_seconds: 60 } };
    const make = async (snapshot: WorkflowDefinition, set: string): Promise<string> => {
      const run = newRun(def, { snapshot });
      await trigger(run);
      await db.pool.query(`UPDATE runs SET ${set} WHERE id = $1`, [run.runId]);
      return run.runId;
    };
    const old = (secs: number) => `now() - make_interval(secs => ${String(secs)})`;
    const timedOut = await make(
      timed,
      `status = 'running', started_at = ${old(120)}, created_at = ${old(130)}`,
    );
    const waiting = await make(
      timed,
      `status = 'waiting_approval', started_at = ${old(61)}, created_at = ${old(125)}`,
    );
    const inside = await make(timed, `status = 'running', started_at = ${old(30)}`);
    const noTimeout = await make(def, `status = 'running', started_at = ${old(100_000)}`);
    const stale = await make(def, `created_at = ${old(7_200)}`);
    const fresh = await make(def, `created_at = ${old(60)}`);
    const flagged = await make(
      timed,
      `status = 'running', started_at = ${old(120)}, cancel_requested_at = now()`,
    );
    const ended = await make(
      timed,
      `status = 'succeeded', started_at = ${old(120)}, finished_at = now()`,
    );

    const find = (queueTtlSeconds: number, limit = 100) =>
      uow.transaction(async (r) => ({
        ok: true,
        due: await r.runs.overLimits({ queueTtlSeconds, limit }),
      }));
    const due = (await find(3_600)).due;
    expect(due.map(({ runId, reason }) => ({ runId, reason }))).toEqual([
      { runId: stale, reason: 'queue_ttl_expired' },
      { runId: timedOut, reason: 'run_timeout' },
      { runId: waiting, reason: 'run_timeout' },
    ]);
    for (const id of [inside, noTimeout, fresh, flagged, ended])
      expect(due.map((d) => d.runId)).not.toContain(id);
    // 0 turns the queue TTL off; the limit caps the batch.
    expect((await find(0)).due.map((d) => d.runId)).toEqual([timedOut, waiting]);
    expect((await find(3_600, 1)).due).toHaveLength(1);
    // Keyset paging: after the first, the rest in order.
    const first = due[0];
    if (first === undefined) throw new Error('no first row');
    const rest = await uow.transaction(async (r) => ({
      ok: true,
      due: await r.runs.overLimits({ queueTtlSeconds: 3_600, limit: 100, after: first }),
    }));
    expect(rest.due.map((d) => d.runId)).toEqual([timedOut, waiting]);
    // A timeout too large for a timestamp is simply not reached, and the scan doesn't fail.
    const huge = await make(
      { ...def, limits: { max_steps: 3, timeout_seconds: Number.MAX_SAFE_INTEGER } },
      `status = 'running', started_at = ${old(120)}`,
    );
    expect((await find(0)).due.map((d) => d.runId)).not.toContain(huge);
  });

  it('REQ-072: a fenced checkpoint can count a poison release toward the reclaim cap', async () => {
    const def = await publishedWorkflow();
    const run = newRun(def);
    await trigger(run);
    await db.pool.query(`UPDATE jobs SET state = 'done' WHERE run_id <> $1`, [run.runId]);
    const c = await uow.transaction(async (r) => ({
      ok: true,
      c: await r.jobs.claimNext('w', 30_000),
    }));
    if (c.c?.lease.runId !== run.runId) throw new Error('claimed the wrong run');
    const lease = c.c.lease;
    await uow.transaction(async (r) => {
      await r.jobs.fence(lease);
      await r.jobs.releaseAfterError(lease, 1_000, 'internal_error: boom');
      await r.runs.advance(lease, { countReclaim: true });
      return { ok: true };
    });
    expect(await readRun(db.pool, run.runId)).toMatchObject({ reclaimCount: 1 });
  });
  it('REQ-416: the first pin of a route stays, other routes add theirs, and a lost lease pins nothing', async () => {
    const def = await publishedWorkflow();
    const run = newRun(def);
    await trigger(run);
    await db.pool.query(`UPDATE jobs SET state = 'done' WHERE run_id <> $1`, [run.runId]);
    const c = await uow.transaction(async (r) => ({
      ok: true,
      c: await r.jobs.claimNext('w', 30_000),
    }));
    if (c.c?.lease.runId !== run.runId) throw new Error('claimed the wrong run');
    const lease = c.c.lease;
    const pin = (route: string, version: number, l = lease) =>
      uow.transaction(async (r) => {
        await r.runs.pinRoute(l, route, version);
        return { ok: true };
      });
    expect(
      (await uow.transaction(async (r) => ({ ok: true, run: await r.runs.load(run.runId) }))).run
        ?.routePins,
    ).toEqual({});
    await pin('smart', 3);
    await pin('smart', 4);
    await pin('cheap', 1);
    const loaded = await uow.transaction(async (r) => ({
      ok: true,
      run: await r.runs.load(run.runId),
    }));
    expect(loaded.run?.routePins).toEqual({ smart: 3, cheap: 1 });
    await expect(
      pin('other', 2, { ...lease, leaseVersion: lease.leaseVersion + 1 }),
    ).rejects.toThrow(/lease/i);
    // Leave no leased job behind for the next test's bulk update.
    await db.pool.query(
      `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = $1`,
      [run.runId],
    );
  });

  it('REQ-289: the first fenced pin of per-node models sticks, a stale lease pins nothing', async () => {
    const def = await publishedWorkflow();
    const run = newRun(def);
    await trigger(run);
    await db.pool.query(`UPDATE jobs SET state = 'done' WHERE run_id <> $1`, [run.runId]);
    const claim = () =>
      uow.transaction(async (r) => ({ ok: true, c: await r.jobs.claimNext('w', 30_000) }));
    const first = await claim();
    if (first.c?.lease.runId !== run.runId) throw new Error('claimed the wrong run');
    const lease = first.c.lease;
    expect(
      (await uow.transaction(async (r) => ({ ok: true, s: await r.runs.load(run.runId) }))).s,
    ).toMatchObject({ aiNodeModels: null });
    const pin = (models: Record<string, string>, l = lease) =>
      uow.transaction(async (r) => {
        await r.jobs.fence(l);
        return { ok: true, pinned: await r.runs.pinAiNodeModels(l, models) };
      });
    expect((await pin({ first: 'beta-large' })).pinned).toEqual({ first: 'beta-large' });
    // A later pin with another map keeps the run's first one.
    expect((await pin({ first: 'gamma-mini' })).pinned).toEqual({ first: 'beta-large' });
    const loaded = await uow.transaction(async (r) => ({
      ok: true,
      s: await r.runs.load(run.runId),
    }));
    expect(loaded.s?.aiNodeModels).toEqual({ first: 'beta-large' });

    // A lease that has moved on can't pin, even straight after its fence was taken.
    await db.pool.query(`UPDATE jobs SET lease_version = lease_version + 1 WHERE run_id = $1`, [
      run.runId,
    ]);
    await expect(
      uow.transaction(async (r) => ({
        ok: true,
        pinned: await r.runs.pinAiNodeModels(lease, { first: 'gamma-mini' }),
      })),
    ).rejects.toMatchObject({ name: 'LeaseLostError' });
  });

  it('REQ-289: the column only takes a JSON object', async () => {
    const def = await publishedWorkflow();
    const run = newRun(def);
    await trigger(run);
    await expect(
      db.pool.query(`UPDATE runs SET ai_node_models = '[]'::jsonb WHERE id = $1`, [run.runId]),
    ).rejects.toThrow(/runs_ai_node_models_check/);
  });

  it('REQ-059: requestCancel takes the job row lock itself, so it waits for a checkpoint to commit', async () => {
    const def = await publishedWorkflow();
    const run = newRun(def);
    await trigger(run);
    const worker = await db.pool.connect();
    try {
      await worker.query('BEGIN');
      await worker.query('SELECT 1 FROM jobs WHERE run_id = $1 FOR UPDATE', [run.runId]);
      let landed = false;
      const cancel = uow
        .transaction(async (r) => ({ ok: true, out: await r.runs.requestCancel(run.runId) }))
        .then((x) => {
          landed = true;
          return x.out;
        });
      await new Promise((res) => setTimeout(res, 200));
      const during = await worker.query<{ t: Date | null }>(
        'SELECT cancel_requested_at AS t FROM runs WHERE id = $1',
        [run.runId],
      );
      expect({ landed, flag: during.rows[0]?.t ?? null }).toEqual({ landed: false, flag: null });
      await worker.query('COMMIT');
      expect(await cancel).toBe('requested');
    } finally {
      worker.release();
    }
  });
});
