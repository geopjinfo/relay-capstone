import { LeaseLostError, type Lease } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  RepositoryError,
  type Repositories,
  type StepWrite,
  type UnitOfWork,
} from '@relay/db';
import {
  insertQueuedRun,
  insertWorkflow,
  readRun,
  waitUntilLeaseExpired,
} from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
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
  wf = await insertWorkflow(db.pool);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

/** A queued run claimed by this test, so its lease is live. */
async function claimedRun(leaseMs = 30_000): Promise<Lease> {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  const c = await uow.transaction(async (r) => ({
    ok: true,
    c: await r.jobs.claimNext('w1', leaseMs),
  }));
  if (c.c?.lease.runId !== runId) throw new Error('claimed the wrong run');
  return c.c.lease;
}

/** Lets `stale` lapse and has a second worker claim the run at lease_version + 1. */
async function reclaimFrom(stale: Lease): Promise<Lease> {
  await waitUntilLeaseExpired(db.pool, stale.runId);
  const c = await uow.transaction(async (r) => ({
    ok: true,
    c: await r.jobs.claimNext('w2', 30_000),
  }));
  if (c.c?.lease.runId !== stale.runId) throw new Error('reclaimed the wrong run');
  return c.c.lease;
}

/** One checkpoint, shaped like the step service's: fence first, then step, then run. */
function checkpoint(lease: Lease, step: StepWrite, extra: { addTokens?: number } = {}) {
  return uow.transaction(async (r) => {
    await r.jobs.fence(lease);
    const outcome = await r.steps.write(lease, step);
    await r.runs.advance(lease, { countStep: outcome === 'inserted', ...extra });
    return { ok: true, outcome };
  });
}

const notify = (lease: Lease, seq: number, rest: Partial<StepWrite>): StepWrite => ({
  stepSeq: seq,
  nodeId: 'send',
  nodeType: 'notify',
  status: 'succeeded',
  attempt: 1,
  ...rest,
  ...(rest.status === 'dispatching' ? { idempotencyKey: `${lease.runId}:${String(seq)}` } : {}),
});

describe('step repository', () => {
  it.each([
    { firstProved: true, state: 'no_effect' },
    { firstProved: false, state: 'unknown' },
  ])(
    'REQ-581: a keyed retry preserves dispatch evidence across attempts (%j)',
    async ({ firstProved, state }) => {
      const lease = await claimedRun();
      const evidence = async () =>
        (
          await uow.transaction(async ({ steps }) => ({
            ok: true,
            rows: await steps.listSummariesForRun(lease.runId),
          }))
        ).rows[0]?.dispatchState;

      await checkpoint(lease, notify(lease, 1, { status: 'dispatching' }));
      await checkpoint(
        lease,
        notify(lease, 1, {
          status: 'retry_wait',
          nextAttemptAfterMs: 1_000,
          dispatchProvedNoEffect: firstProved,
        }),
      );
      expect(await evidence()).toBe(state);
      await checkpoint(lease, notify(lease, 1, { status: 'dispatching', attempt: 2 }));
      expect(await evidence()).toBe(firstProved ? 'pending' : 'unknown');
      await checkpoint(
        lease,
        notify(lease, 1, {
          status: 'failed',
          attempt: 2,
          dispatchProvedNoEffect: true,
        }),
      );
      expect(await evidence()).toBe(state);
    },
  );

  it('REQ-051: a side effect commits its dispatching row and key, then its result on the same row', async () => {
    const lease = await claimedRun();
    const first = await checkpoint(
      lease,
      notify(lease, 1, { status: 'dispatching', resolvedInput: { to: '#t' } }),
    );
    expect(first.outcome).toBe('inserted');
    const open = await uow.transaction(async (r) => ({
      ok: true,
      s: await r.steps.findOpen(lease.runId),
    }));
    expect(open.s).toMatchObject({
      stepSeq: 1,
      status: 'dispatching',
      idempotencyKey: `${lease.runId}:1`,
      attempt: 1,
    });

    const result = await checkpoint(
      lease,
      notify(lease, 1, { status: 'succeeded', output: { delivered: true }, elapsedMs: 40 }),
    );
    expect(result.outcome).toBe('updated');
    const steps = await uow.transaction(async (r) => ({
      ok: true,
      s: await r.steps.listForRun(lease.runId),
    }));
    expect(steps.s).toHaveLength(1);
    expect(steps.s[0]).toMatchObject({
      status: 'succeeded',
      idempotencyKey: `${lease.runId}:1`,
      resolvedInput: { to: '#t' },
      output: { delivered: true },
    });
    expect(steps.s[0]?.finishedAt).not.toBeNull();
  });

  it('REQ-057: steps_executed goes up once per step_seq, never for a later checkpoint of the same step', async () => {
    const lease = await claimedRun();
    await checkpoint(lease, notify(lease, 1, { status: 'dispatching' }));
    await checkpoint(
      lease,
      notify(lease, 1, {
        status: 'retry_wait',
        nextAttemptAfterMs: 1_000,
        error: { code: 'upstream_http', message: '503' },
      }),
    );
    await checkpoint(lease, notify(lease, 1, { status: 'dispatching', attempt: 2 }));
    await checkpoint(lease, notify(lease, 1, { status: 'succeeded', attempt: 2 }));
    await checkpoint(lease, {
      stepSeq: 2,
      nodeId: 'check',
      nodeType: 'condition',
      status: 'succeeded',
      attempt: 1,
    });
    expect(
      (
        await db.pool.query<{ n: number }>('SELECT steps_executed AS n FROM runs WHERE id = $1', [
          lease.runId,
        ])
      ).rows[0]?.n,
    ).toBe(2);
  });

  it('REQ-053: a retry reuses the open row with its step_seq and key; a second open row is refused', async () => {
    const lease = await claimedRun();
    await checkpoint(lease, notify(lease, 1, { status: 'dispatching' }));
    await checkpoint(lease, notify(lease, 1, { status: 'retry_wait', nextAttemptAfterMs: 5_000 }));
    const open = await uow.transaction(async (r) => ({
      ok: true,
      s: await r.steps.findOpen(lease.runId),
    }));
    expect(open.s).toMatchObject({
      stepSeq: 1,
      status: 'retry_wait',
      idempotencyKey: `${lease.runId}:1`,
    });
    const wait = await db.pool.query<{ later: boolean }>(
      `SELECT next_attempt_at > now() + interval '4 seconds' AS later FROM steps WHERE run_id = $1`,
      [lease.runId],
    );
    expect(wait.rows[0]?.later).toBe(true);
    await expect(checkpoint(lease, notify(lease, 2, { status: 'waiting' }))).rejects.toMatchObject({
      constraint: 'steps_one_open_per_run',
    });
  });

  it('REQ-010: resume_at is written once and never recomputed by a later checkpoint', async () => {
    const lease = await claimedRun();
    const delay = { stepSeq: 1, nodeId: 'hold', nodeType: 'delay', attempt: 1 } as const;
    await checkpoint(lease, { ...delay, status: 'waiting', resumeAfterMs: 60_000 });
    const before = await db.pool.query<{ t: Date }>(
      'SELECT resume_at AS t FROM steps WHERE run_id = $1',
      [lease.runId],
    );
    await checkpoint(lease, { ...delay, status: 'waiting', resumeAfterMs: 1 });
    await checkpoint(lease, { ...delay, status: 'succeeded', output: {} });
    const after = await db.pool.query<{ t: Date }>(
      'SELECT resume_at AS t FROM steps WHERE run_id = $1',
      [lease.runId],
    );
    expect(after.rows[0]?.t).toEqual(before.rows[0]?.t);
  });

  it('REQ-008: a final row is never rewritten', async () => {
    const lease = await claimedRun();
    await checkpoint(lease, notify(lease, 1, { status: 'succeeded', output: { n: 1 } }));
    await expect(checkpoint(lease, notify(lease, 1, { status: 'failed' }))).rejects.toBeInstanceOf(
      RepositoryError,
    );
    const rows = await uow.transaction(async (r) => ({
      ok: true,
      s: await r.steps.listForRun(lease.runId),
    }));
    expect(rows.s[0]).toMatchObject({ status: 'succeeded', output: { n: 1 } });
  });

  it('REQ-051: a worker whose lease was reclaimed fails its whole checkpoint and writes nothing', async () => {
    const stale = await claimedRun(300);
    await reclaimFrom(stale);
    await expect(
      checkpoint(stale, notify(stale, 1, { status: 'dispatching' })),
    ).rejects.toBeInstanceOf(LeaseLostError);
    // The guard on each write holds even for a caller that skips the fence.
    await expect(
      uow.transaction(async (r) => {
        await r.steps.write(stale, notify(stale, 1, { status: 'dispatching' }));
        return { ok: true };
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await expect(
      uow.transaction(async (r) => {
        await r.runs.advance(stale, { countStep: true });
        return { ok: true };
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    const rows = await db.pool.query('SELECT 1 FROM steps WHERE run_id = $1', [stale.runId]);
    expect(rows.rowCount).toBe(0);
    expect((await readRun(db.pool, stale.runId)).status).toBe('running');
    const count = await db.pool.query<{ n: number }>(
      'SELECT steps_executed AS n FROM runs WHERE id = $1',
      [stale.runId],
    );
    expect(count.rows[0]?.n).toBe(0);
  });

  it('REQ-051: a stale holder that finds the step already finished by the new owner gets LeaseLostError', async () => {
    const stale = await claimedRun(300);
    const fresh = await reclaimFrom(stale);
    await checkpoint(fresh, notify(fresh, 1, { status: 'succeeded' }));
    await expect(
      uow.transaction(async (r) => {
        await r.steps.write(stale, notify(stale, 1, { status: 'succeeded' }));
        return { ok: true };
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await uow.transaction(async (r) => {
      await r.jobs.fence(fresh);
      await r.runs.advance(fresh, { status: 'succeeded' });
      return { ok: true };
    });
    await expect(
      uow.transaction(async (r) => {
        await r.runs.advance(stale, { status: 'failed' });
        return { ok: true };
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
  });

  it('D-065: a write for another node never finishes the open row of this step_seq', async () => {
    const lease = await claimedRun();
    await checkpoint(lease, {
      stepSeq: 1,
      nodeId: 'ship',
      nodeType: 'order_action',
      status: 'dispatching',
      attempt: 1,
      idempotencyKey: `${lease.runId}:1`,
    });
    await expect(
      checkpoint(lease, notify(lease, 1, { status: 'succeeded' })),
    ).rejects.toBeInstanceOf(RepositoryError);
    const open = await uow.transaction(async (r) => ({
      ok: true,
      s: await r.steps.findOpen(lease.runId),
    }));
    expect(open.s).toMatchObject({ stepSeq: 1, nodeId: 'ship', status: 'dispatching' });
  });

  it('REQ-014: an AI step records its tokens and the run keeps the total', async () => {
    const lease = await claimedRun();
    const ai = { nodeId: 'classify', nodeType: 'ai', status: 'succeeded', attempt: 1 } as const;
    await checkpoint(
      lease,
      { ...ai, stepSeq: 1, tokens: { prompt: 120, completion: 30 } },
      { addTokens: 150 },
    );
    await checkpoint(
      lease,
      { ...ai, stepSeq: 2, tokens: { prompt: 10, completion: 5 } },
      { addTokens: 15 },
    );
    const run = await db.pool.query<{ t: number }>(
      'SELECT ai_tokens_used AS t FROM runs WHERE id = $1',
      [lease.runId],
    );
    expect(run.rows[0]?.t).toBe(165);
    const steps = await uow.transaction(async (r) => ({
      ok: true,
      s: await r.steps.listForRun(lease.runId),
    }));
    expect(steps.s.map((s) => [s.tokensPrompt, s.tokensCompletion])).toEqual([
      [120, 30],
      [10, 5],
    ]);
  });

  it('REQ-059: ending a run closes its open step row in the same transaction', async () => {
    const lease = await claimedRun();
    await checkpoint(lease, notify(lease, 1, { status: 'retry_wait', nextAttemptAfterMs: 5_000 }));
    await uow.transaction(async (r) => {
      await r.jobs.fence(lease);
      const closed = await r.steps.closeOpen(lease, 'cancelled', {
        code: 'cancelled',
        message: 'run cancelled',
      });
      expect(closed).toBe(1);
      await r.runs.advance(lease, {
        status: 'cancelled',
        error: { code: 'cancelled', message: 'run cancelled' },
      });
      await r.jobs.finish(lease);
      return { ok: true };
    });
    const run = await db.pool.query<{ status: string; finished: boolean }>(
      'SELECT status, finished_at IS NOT NULL AS finished FROM runs WHERE id = $1',
      [lease.runId],
    );
    expect(run.rows[0]).toEqual({ status: 'cancelled', finished: true });
    const step = await db.pool.query<{ status: string; next: Date | null }>(
      'SELECT status, next_attempt_at AS next FROM steps WHERE run_id = $1',
      [lease.runId],
    );
    expect(step.rows[0]).toEqual({ status: 'cancelled', next: null });
  });

  it('REQ-059: the cancel flag is visible to the checkpoint that reads it after the fence', async () => {
    const lease = await claimedRun();
    const read = () =>
      uow.transaction(async (r) => {
        await r.jobs.fence(lease);
        return { ok: true, flag: await r.runs.cancelRequested(lease) };
      });
    expect((await read()).flag).toBe(false);
    await db.pool.query('UPDATE runs SET cancel_requested_at = now() WHERE id = $1', [lease.runId]);
    expect((await read()).flag).toBe(true);
  });

  it('REQ-059: an api cancel that arrives during a checkpoint waits on the job lock and lands after it commits', async () => {
    const lease = await claimedRun();
    const api = await db.pool.connect();
    try {
      let apiDone = false;
      let cancel: Promise<unknown> = Promise.resolve();
      const seen = await uow.transaction(async (r) => {
        await r.jobs.fence(lease);
        // The api's cancel, in its lock order: the job row first, so it queues behind the fence.
        cancel = (async () => {
          await api.query('BEGIN');
          await api.query('SELECT 1 FROM jobs WHERE run_id = $1 FOR UPDATE', [lease.runId]);
          await api.query(
            'UPDATE runs SET cancel_requested_at = coalesce(cancel_requested_at, now()) WHERE id = $1',
            [lease.runId],
          );
          await api.query('COMMIT');
          apiDone = true;
        })();
        await new Promise((res) => setTimeout(res, 200));
        return { ok: true, flag: await r.runs.cancelRequested(lease), apiDone };
      });
      expect(seen).toMatchObject({ flag: false, apiDone: false });
      await cancel;
      const next = await uow.transaction(async (r) => {
        await r.jobs.fence(lease);
        return { ok: true, flag: await r.runs.cancelRequested(lease) };
      });
      expect(next.flag).toBe(true);
    } finally {
      api.release();
    }
  });

  it('REQ-020: a run that is already terminal is never advanced again', async () => {
    const lease = await claimedRun();
    await uow.transaction(async (r) => {
      await r.jobs.fence(lease);
      await r.runs.advance(lease, { status: 'succeeded', currentNodeId: null });
      return { ok: true };
    });
    await expect(
      uow.transaction(async (r) => {
        await r.runs.advance(lease, { status: 'failed' });
        return { ok: true };
      }),
    ).rejects.toBeInstanceOf(RepositoryError);
  });

  it('REQ-227: summary reads leave the payload columns out, and one step reads in full', async () => {
    const lease = await claimedRun();
    await checkpoint(
      lease,
      notify(lease, 1, {
        resolvedInput: { to: '#t' },
        output: { sent: true },
        attempts: [{ kind: 'http_call', status: 200, replayed: false }],
      }),
    );
    const out = await uow.transaction(async (r) => ({
      ok: true,
      summary: await r.steps.listSummariesForRun(lease.runId),
      full: await r.steps.listForRun(lease.runId),
      one: await r.steps.getForRun(lease.runId, 1),
      none: await r.steps.getForRun(lease.runId, 2),
    }));
    expect(out.full[0]).toMatchObject({ resolvedInput: { to: '#t' }, output: { sent: true } });
    expect(out.summary).toEqual([
      { ...out.full[0], resolvedInput: null, output: null, attempts: null },
    ]);
    expect(out.one).toEqual(out.full[0]);
    expect(out.none).toBeNull();
  });
});
