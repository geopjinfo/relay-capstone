import { DatabaseFailureError, LeaseLostError, MAX_DELAY_SECONDS, type Lease } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type ClaimOutcome,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  insertQueuedRun,
  insertWorkflow,
  readJob,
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
      max: 6,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
  wf = await insertWorkflow(db.pool);
});
beforeEach(async () => {
  // Each test sees only its own jobs.
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

const claim = (owner = 'w1', leaseMs = 1_000): Promise<ClaimOutcome | null> =>
  uow
    .transaction(async (r) => ({ ok: true, c: await r.jobs.claimNext(owner, leaseMs) }))
    .then((x) => x.c);
async function claimLease(owner = 'w1', leaseMs = 1_000): Promise<Lease> {
  const c = await claim(owner, leaseMs);
  if (c === null) throw new Error('nothing claimed');
  return c.lease;
}
const inTx = (fn: (r: Repositories) => Promise<void>): Promise<{ ok: true }> =>
  uow.transaction(async (r) => {
    await fn(r);
    return { ok: true };
  });

const claimBatch = (limit: number, owner = 'batch'): Promise<ClaimOutcome[]> =>
  uow
    .transaction(async (r) => ({ ok: true, claims: await r.jobs.claimBatch(owner, 30_000, limit) }))
    .then((x) => x.claims);

describe('batch claims', () => {
  it('REQ-645: claims distinct eligible runs up to the limit', async () => {
    const first = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -90_000 });
    const second = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -60_000 });
    const third = await insertQueuedRun(db.pool, { workflowId: wf });
    const gated = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -120_000 });
    const early = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -120_000 });
    await db.pool.query("UPDATE runs SET required_features = '{secret_refs}' WHERE id = $1", [
      gated,
    ]);
    await db.pool.query('UPDATE jobs SET priority_ms = 3600000 WHERE run_id = $1', [early]);
    expect((await claimBatch(2)).map((c) => c.lease.runId)).toEqual([first, second]);
    expect(await readRun(db.pool, first)).toMatchObject({ status: 'running', reclaimCount: 0 });
    expect(await readRun(db.pool, second)).toMatchObject({ status: 'running', reclaimCount: 0 });
    expect(await readJob(db.pool, third)).toMatchObject({ state: 'ready' });
    expect((await claimBatch(3)).map((c) => c.lease.runId)).toEqual([third]);
  });

  it('REQ-645: fills from expired leases in expiry order before taking due ready jobs', async () => {
    const newerExpiry = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -60_000 });
    const olderExpiry = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -50_000 });
    await claimLease('old', 30_000);
    await claimLease('old', 30_000);
    const ready = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -120_000 });
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() -
        (CASE WHEN run_id = $1 THEN interval '2 seconds' ELSE interval '1 second' END)
        WHERE run_id IN ($1, $2)`,
      [olderExpiry, newerExpiry],
    );
    const results = await claimBatch(3);
    expect(
      results.map(({ lease, reclaimCount }) => [lease.runId, lease.reclaimed, reclaimCount]),
    ).toEqual([
      [olderExpiry, true, 1],
      [newerExpiry, true, 1],
      [ready, false, 0],
    ]);
  });

  it('REQ-645: concurrent batch claimers skip jobs locked by the other transaction', async () => {
    const ids = await Promise.all(
      Array.from({ length: 4 }, () => insertQueuedRun(db.pool, { workflowId: wf })),
    );
    await inTx(async (r) => {
      const first = await r.jobs.claimBatch('first', 30_000, 2);
      // Keep the first claim uncommitted while the second worker claims.
      const second = await claimBatch(2, 'second');
      expect(first).toHaveLength(2);
      expect(second).toHaveLength(2);
      expect(new Set([...first, ...second].map((c) => c.lease.runId))).toEqual(new Set(ids));
    });
  });

  it('REQ-645: reclaiming one batch member fences its old lease independently', async () => {
    const first = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -60_000 });
    await insertQueuedRun(db.pool, { workflowId: wf });
    const [old, other] = await claimBatch(2);
    if (old === undefined || other === undefined) throw new Error('expected two leases');
    await db.pool.query(
      "UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1",
      [first],
    );
    const [reclaimed] = await claimBatch(2, 'another');
    if (reclaimed === undefined) throw new Error('expected a reclaim');
    expect(reclaimed.lease).toMatchObject({ runId: first, leaseVersion: 2, reclaimed: true });
    await expect(inTx((r) => r.jobs.fence(old.lease))).rejects.toEqual(
      new LeaseLostError(first, 1),
    );
    await inTx(async (r) => {
      await r.jobs.fence(other.lease);
      await r.jobs.fence(reclaimed.lease);
    });
  });

  it.each([false, true])(
    'REQ-645: limit one chooses what claimNext chooses with an expired lease present=%s',
    async (expired) => {
      const first = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -60_000 });
      await insertQueuedRun(db.pool, { workflowId: wf });
      if (expired) {
        await claimLease();
        await db.pool.query(
          "UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1",
          [first],
        );
        await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -120_000 });
      }
      const { choice } = await uow.transaction(async (r) => ({
        ok: false,
        choice: (await r.jobs.claimNext('single', 30_000))?.lease.runId,
      }));
      expect(choice).toBe(first);
      expect((await claimBatch(1)).map((c) => c.lease.runId)).toEqual([choice]);
    },
  );
});

describe('job repository', () => {
  it('REQ-643: counts due and leased jobs, including expired leases, and excludes other jobs', async () => {
    await insertQueuedRun(db.pool, { workflowId: wf });
    const leased = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: 3_600_000 });
    const parked = await insertQueuedRun(db.pool, { workflowId: wf });
    const done = await insertQueuedRun(db.pool, { workflowId: wf });
    await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: 3_600_000 });
    const dueWithCredit = await insertQueuedRun(db.pool, {
      workflowId: wf,
      runAtOffsetMs: -7_200_000,
    });
    const earlyWithCredit = await insertQueuedRun(db.pool, {
      workflowId: wf,
      runAtOffsetMs: -3_600_000,
    });
    await db.pool.query(
      `UPDATE jobs SET state = 'leased', lease_owner = 'w1', lease_expires_at = now() - interval '1 second'
       WHERE run_id = $1`,
      [leased],
    );
    await db.pool.query(`UPDATE jobs SET state = 'parked' WHERE run_id = $1`, [parked]);
    await db.pool.query(`UPDATE jobs SET state = 'done' WHERE run_id = $1`, [done]);
    await db.pool.query(`UPDATE jobs SET priority_ms = 5400000 WHERE run_id IN ($1, $2)`, [
      dueWithCredit,
      earlyWithCredit,
    ]);
    const { count } = await uow.transaction(async (r) => ({
      ok: true,
      count: await r.jobs.countDueOrLeased(),
    }));
    expect(count).toBe(3);
  });

  it('REQ-007: claim takes a ready job, bumps lease_version and claims, and sets the run running', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const c = await claim('w1', 1_000);
    expect(c).toMatchObject({
      kind: 'claimed',
      reclaimCount: 0,
      lease: { runId, leaseVersion: 1, owner: 'w1', leaseMs: 1_000, reclaimed: false },
    });
    expect(await readJob(db.pool, runId)).toMatchObject({
      state: 'leased',
      leaseOwner: 'w1',
      claims: 1,
      leaseLive: true,
    });
    const run = await readRun(db.pool, runId);
    expect(run.status).toBe('running');
    expect(run.startedAt).not.toBeNull();
    expect(await claim()).toBeNull();
  });

  it('REQ-063: lease expiry is computed on the database clock', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await claimLease('w1', 20_000);
    const res = await db.pool.query<{ ms: number }>(
      `SELECT extract(epoch FROM lease_expires_at - now()) * 1000 AS ms FROM jobs WHERE run_id = $1`,
      [runId],
    );
    const ms = Number(res.rows[0]?.ms);
    expect(ms).toBeGreaterThan(19_000);
    expect(ms).toBeLessThanOrEqual(20_000);
  });

  it('REQ-104: SKIP LOCKED hands concurrent claimers different jobs', async () => {
    const ids = await Promise.all(
      Array.from({ length: 6 }, () => insertQueuedRun(db.pool, { workflowId: wf })),
    );
    const leases = await Promise.all(ids.map((_, i) => claimLease(`w${String(i)}`)));
    expect(new Set(leases.map((l) => l.runId))).toEqual(new Set(ids));
  });

  it('REQ-052: only due jobs are claimed, and terminal runs never are', async () => {
    const later = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: 60_000 });
    const terminal = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(`UPDATE runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [
      terminal,
    ]);
    expect(await claim()).toBeNull();
    expect((await readJob(db.pool, later)).state).toBe('ready');
  });

  it('REQ-007: an expired lease is claimed again with lease_version + 1 and counted as a reclaim', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await claimLease('w1', 300);
    expect(await claim('w2')).toBeNull();
    await waitUntilLeaseExpired(db.pool, runId);
    const c = await claim('w2');
    expect(c).toMatchObject({
      reclaimCount: 1,
      lease: { runId, leaseVersion: 2, owner: 'w2', reclaimed: true },
    });
    expect((await readRun(db.pool, runId)).reclaimCount).toBe(1);
  });

  it('REQ-007: heartbeat renews a live lease and throws LeaseLostError for a stale one', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const first = await claimLease('w1', 300);
    await new Promise((r) => setTimeout(r, 150));
    await uow.transaction(async (r) => {
      await r.jobs.heartbeat({ ...first, leaseMs: 5_000 });
      return { ok: true };
    });
    expect((await readJob(db.pool, runId)).leaseLive).toBe(true);
    await expect(inTx((r) => r.jobs.heartbeat({ ...first, leaseVersion: 7 }))).rejects.toEqual(
      new LeaseLostError(runId, 7),
    );
  });

  it('REQ-575: a bounded heartbeat gives up behind a held row lock instead of using up the lease', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const lease = await claimLease('w1', 10_000);
    const holder = await db.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM jobs WHERE run_id = $1 FOR UPDATE', [runId]);
      const started = Date.now();
      const err: unknown = await inTx((r) => r.jobs.heartbeat(lease, 300)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DatabaseFailureError);
      expect(String(err)).toMatch(/canceling statement due to (lock|statement) timeout/);
      // Well under the pool's 5 s statement timeout, the bound a beat had before.
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    // The bound is local to the beat's transaction; the next one renews as usual.
    await inTx((r) => r.jobs.heartbeat(lease, 300));
    expect((await readJob(db.pool, runId)).leaseLive).toBe(true);
    const { rows } = await pool.query<{ t: string }>(
      "SELECT current_setting('statement_timeout') AS t",
    );
    expect(rows[0]?.t).toBe('5s');
  });

  it('REQ-270: a lease_version reused by another owner, as after a failover that lost commits, fences out the old holder', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const held = await claimLease('w1', 5_000);
    // The promoted replica never saw w1's claim, so w2 claimed the run at the same version.
    await db.pool.query(`UPDATE jobs SET lease_owner = 'w2' WHERE run_id = $1`, [runId]);
    const lost = new LeaseLostError(runId, held.leaseVersion);
    const before = await db.pool.query(
      `SELECT state, lease_version, lease_owner, lease_expires_at, run_at FROM jobs WHERE run_id = $1`,
      [runId],
    );
    await expect(inTx((r) => r.jobs.heartbeat(held))).rejects.toEqual(lost);
    await expect(inTx((r) => r.jobs.fence(held))).rejects.toEqual(lost);
    await expect(inTx((r) => r.jobs.finish(held))).rejects.toEqual(lost);
    await expect(inTx((r) => r.jobs.park(held))).rejects.toEqual(lost);
    await expect(inTx((r) => r.jobs.release(held, 0))).rejects.toEqual(lost);
    await expect(inTx((r) => r.jobs.releaseAfterError(held, 0, 'boom'))).rejects.toEqual(lost);
    const after = await db.pool.query(
      `SELECT state, lease_version, lease_owner, lease_expires_at, run_at FROM jobs WHERE run_id = $1`,
      [runId],
    );
    expect(after.rows).toEqual(before.rows);
    await inTx((r) => r.jobs.heartbeat({ ...held, owner: 'w2' }));
    expect((await readJob(db.pool, runId)).leaseLive).toBe(true);
  });

  it('REQ-209b: the longest allowed delay (30 days) is a valid run_at on the database clock', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const lease = await claimLease();
    await inTx(async (r) => {
      await r.jobs.fence(lease);
      await r.jobs.release(lease, MAX_DELAY_SECONDS * 1_000);
    });
    const { rows } = await db.pool.query<{ secs: number }>(
      'SELECT extract(epoch FROM run_at - now())::float8 AS secs FROM jobs WHERE run_id = $1',
      [runId],
    );
    expect(rows[0]?.secs).toBeGreaterThan(MAX_DELAY_SECONDS - 60);
    expect(rows[0]?.secs).toBeLessThanOrEqual(MAX_DELAY_SECONDS);
  });

  it('REQ-209b: an unbounded delay would fail every checkpoint, which is why publish caps it', async () => {
    await insertQueuedRun(db.pool, { workflowId: wf });
    const lease = await claimLease();
    // 1e23 ms (1e20 seconds) overflows Postgres' interval, so this transaction can never commit.
    await expect(
      inTx(async (r) => {
        await r.jobs.fence(lease);
        await r.jobs.release(lease, 1e23);
      }),
    ).rejects.toThrow(/out of range/);
  });

  it('REQ-052: release clears the lease and sets run_at on the database clock; the next claim waits for it', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const lease = await claimLease();
    await inTx(async (r) => {
      await r.jobs.fence(lease);
      await r.jobs.release(lease, 400);
    });
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'ready', leaseOwner: null });
    expect(await claim()).toBeNull();
    await new Promise((r) => setTimeout(r, 500));
    const again = await claimLease();
    expect(again).toMatchObject({ runId, leaseVersion: 2, reclaimed: false });
    // A release is not a reclaim.
    expect((await readRun(db.pool, runId)).reclaimCount).toBe(0);
    // The old lease can't write after the release.
    await expect(inTx((r) => r.jobs.heartbeat(lease))).rejects.toBeInstanceOf(LeaseLostError);
  });

  it('REQ-065: a checkpoint whose fence waited on a release at the same lease_version matches 0 rows and writes nothing', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const lease = await claimLease('w1', 5_000);

    let releaseA = (): void => undefined;
    const holdA = new Promise<void>((r) => (releaseA = r));
    let aFenced = (): void => undefined;
    const fenced = new Promise<void>((r) => (aFenced = r));
    const a = inTx(async (r) => {
      await r.jobs.fence(lease);
      await r.jobs.release(lease, 0);
      aFenced();
      await holdA;
    });
    await fenced;
    // B is a stale copy of the same claim: its fence blocks on A's row lock. Settled at once,
    // since B can reject while this awaits A, which would count as an unhandled rejection.
    const b = inTx(async (r) => {
      await r.jobs.fence(lease);
      await r.jobs.finish(lease);
    }).then(
      () => null,
      (err: unknown) => err,
    );
    await new Promise((r) => setTimeout(r, 200));
    releaseA();
    await a;
    expect(await b).toBeInstanceOf(LeaseLostError);
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'ready', leaseVersion: 1 });
  });

  it('REQ-065: a failed fence rolls back the writes before it in the same transaction', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const lease = await claimLease('w1', 5_000);
    await expect(
      inTx(async (r) => {
        await r.jobs.release(lease, 0);
        await r.jobs.fence(lease);
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'leased', leaseOwner: 'w1' });
  });

  it('REQ-007: finish marks the job done and no worker claims it again', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const lease = await claimLease();
    await inTx(async (r) => {
      await r.jobs.fence(lease);
      await r.jobs.finish(lease);
    });
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'done', leaseOwner: null });
    expect(await claim()).toBeNull();
  });
  it('REQ-072: a poison release sets last_error and backoff, the next claim reports it, and only a checkpoint fence clears it', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const lease = await claimLease();
    await inTx(async (r) => {
      await r.jobs.fence(lease);
      await r.jobs.releaseAfterError(lease, 0, 'internal_error: boom');
    });
    const job = await db.pool.query<{ state: string; last_error: string | null }>(
      'SELECT state, last_error FROM jobs WHERE run_id = $1',
      [runId],
    );
    expect(job.rows[0]).toEqual({ state: 'ready', last_error: 'internal_error: boom' });
    const again = await claim();
    expect(again).toMatchObject({ lastError: 'internal_error: boom', lease: { runId } });
    if (again === null) throw new Error('nothing claimed');
    // A heartbeat is not a checkpoint: the error stays until one commits.
    await inTx((r) => r.jobs.heartbeat(again.lease));
    const kept = await db.pool.query<{ e: string | null }>(
      'SELECT last_error AS e FROM jobs WHERE run_id = $1',
      [runId],
    );
    expect(kept.rows[0]?.e).toBe('internal_error: boom');
    await inTx((r) => r.jobs.fence(again.lease));
    const cleared = await db.pool.query<{ e: string | null }>(
      'SELECT last_error AS e FROM jobs WHERE run_id = $1',
      [runId],
    );
    expect(cleared.rows[0]?.e).toBeNull();
  });

  it('REQ-072: releaseAfterError under a lost lease writes nothing', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const lease = await claimLease();
    const stale = { ...lease, leaseVersion: lease.leaseVersion - 1 };
    await expect(inTx((r) => r.jobs.releaseAfterError(stale, 0, 'x'))).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'leased' });
  });
  it('REQ-043: the api ends a parked or ready job with lease_version + 1, and never a leased one', async () => {
    const parkedRun = await insertQueuedRun(db.pool, { workflowId: wf });
    const parked = await claimLease();
    await inTx((r) => r.jobs.park(parked));
    const readyRun = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: 60_000 });
    const before = {
      parked: await readJob(db.pool, parkedRun),
      ready: await readJob(db.pool, readyRun),
    };
    const ended = await uow.transaction(async (r) => {
      await r.jobs.lockForUpdate(parkedRun);
      const a = await r.jobs.endUnleased(parkedRun);
      await r.jobs.lockForUpdate(readyRun);
      return { ok: true, a, b: await r.jobs.endUnleased(readyRun) };
    });
    expect(ended).toMatchObject({ a: true, b: true });
    expect(await readJob(db.pool, parkedRun)).toMatchObject({
      state: 'done',
      leaseVersion: before.parked.leaseVersion + 1,
    });
    expect(await readJob(db.pool, readyRun)).toMatchObject({
      state: 'done',
      leaseVersion: before.ready.leaseVersion + 1,
    });
    // A done job stays as it is, and so does a leased one: that run takes the flag path.
    const leasedRun = await insertQueuedRun(db.pool, { workflowId: wf });
    await claimLease();
    const leasedBefore = await readJob(db.pool, leasedRun);
    const again = await uow.transaction(async (r) => ({
      ok: true,
      done: await r.jobs.endUnleased(parkedRun),
      leased: await r.jobs.endUnleased(leasedRun),
    }));
    expect(again).toMatchObject({ done: false, leased: false });
    expect(await readJob(db.pool, leasedRun)).toEqual(leasedBefore);
  });

  it('REQ-261: dueReadyUpTo counts the due ready backlog and stops at its cap', async () => {
    const count = (cap: number) =>
      uow
        .transaction(async (r) => ({ ok: true, n: await r.jobs.dueReadyUpTo(cap) }))
        .then((x) => x.n);
    expect(await count(10)).toBe(0);
    const runs: string[] = [];
    for (let i = 0; i < 4; i += 1) runs.push(await insertQueuedRun(db.pool, { workflowId: wf }));
    expect(await count(10)).toBe(4);
    expect(await count(3)).toBe(3);
    // A leased job, a done one and one not yet due are not backlog.
    const leased = (await claimLease()).runId;
    const [done, later] = runs.filter((r) => r !== leased);
    await db.pool.query(`UPDATE jobs SET state = 'done' WHERE run_id = $1`, [done]);
    await db.pool.query(`UPDATE jobs SET run_at = now() + interval '1 hour' WHERE run_id = $1`, [
      later,
    ]);
    expect(await count(10)).toBe(1);
  });
});
