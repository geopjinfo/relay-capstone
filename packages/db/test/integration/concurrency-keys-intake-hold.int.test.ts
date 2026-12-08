import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_SCOPE,
  type ClaimContended,
  type ClaimOutcome,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// REQ-264 with REQ-385 (D-1764, D-1765): a held run's job keeps its concurrency key, a held job
// is never a lease of its key, and a hold racing a keyed claim on the same job leaves either a
// lease or a parked job with its key, never both and never a lost key.

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let wf: string;

const FEATURES = ['concurrency_keys'];
const APP = 'relay-keys-hold:test';

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 6,
      applicationName: APP,
      statementTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), (ex) => createRepositories(ex, DEFAULT_SCOPE));
});
beforeEach(async () => {
  await db.pool.query(`UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL,
    intake_held_at = NULL`);
  await db.pool.query('DELETE FROM workflow_intake_holds');
  wf = await insertWorkflow(db.pool);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

type Keyed = ClaimOutcome | ClaimContended | null;

const tx = <T>(fn: (r: Repositories) => Promise<T>): Promise<T> =>
  uow.transaction(async (r) => ({ ok: true, v: await fn(r) })).then((x) => x.v);

const hold = () =>
  tx(async (r) => {
    await r.intakeHolds.lockWorkflow(wf);
    await r.intakeHolds.place(wf, 'usr_ops', 'vendor outage');
    return r.intakeHolds.holdReady(wf);
  });

const release = () =>
  tx(async (r) => {
    await r.intakeHolds.lockWorkflow(wf);
    await r.intakeHolds.remove(wf);
    return r.intakeHolds.releaseBatch(wf, 1_000);
  });

const claimKeyed = (owner = 'w1'): Promise<Keyed> =>
  tx((r) => r.jobs.claimKeyed(owner, 30_000, FEATURES));

/** A queued run with no job yet, marked as needing the keyed claim, as trigger-service makes. */
async function bareRun(): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -1_000 });
  await db.pool.query('DELETE FROM jobs WHERE run_id = $1', [id]);
  await db.pool.query('UPDATE runs SET required_features = $2 WHERE id = $1', [id, FEATURES]);
  return id;
}

async function keyedReady(key: string, limit: number): Promise<string> {
  const id = await bareRun();
  await tx((r) => r.jobs.enqueueAtIntake(id, 0, false, { key, limit }));
  return id;
}

async function job(runId: string) {
  const { rows } = await db.pool.query<{
    state: string;
    held: boolean;
    concurrency_key: string | null;
    concurrency_limit: number | null;
  }>(
    `SELECT state, intake_held_at IS NOT NULL AS held, concurrency_key, concurrency_limit
       FROM jobs WHERE run_id = $1`,
    [runId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no job for ${runId}`);
  return row;
}

function claimedRun(c: Keyed): string {
  if (c === null || c.kind !== 'claimed')
    throw new Error(`expected a claim, got ${String(c?.kind)}`);
  return c.lease.runId;
}

/** Resolves once a backend of this pool waits on a lock. */
async function someoneWaits(): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [APP],
    );
    if ((rows[0]?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('no backend waited on a lock');
}

/** A keyed claim held open before COMMIT, so a hold can queue behind its job row. */
function heldClaim(): { claimed: Promise<Keyed>; done: Promise<unknown>; commit: () => void } {
  let commit = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    commit = resolve;
  });
  let report: (c: Keyed) => void = () => undefined;
  const claimed = new Promise<Keyed>((resolve) => {
    report = resolve;
  });
  const done = uow.transaction(async (r) => {
    report(await r.jobs.claimKeyed('w1', 30_000, FEATURES));
    await gate;
    return { ok: true };
  });
  return { claimed, done, commit };
}

describe('concurrency keys under an intake hold', () => {
  it('REQ-264: enqueueAtIntake parks a held run with its concurrency key and limit', async () => {
    const id = await bareRun();
    await tx((r) => r.jobs.enqueueAtIntake(id, 0, true, { key: 'tenant-a', limit: 2 }));
    expect(await job(id)).toEqual({
      state: 'parked',
      held: true,
      concurrency_key: 'tenant-a',
      concurrency_limit: 2,
    });
  });

  it('REQ-264: a hold parks a keyed ready job and keeps its key; released, the limit still holds', async () => {
    const a = await keyedReady('tenant-a', 1);
    const b = await keyedReady('tenant-a', 1);
    expect(await hold()).toBe(2);
    expect(await job(a)).toMatchObject({ state: 'parked', concurrency_key: 'tenant-a' });
    expect(await claimKeyed()).toBeNull();
    expect(await release()).toEqual({ selected: 2, released: 2 });
    expect(await job(b)).toMatchObject({ state: 'ready', held: false, concurrency_limit: 1 });
    const first = claimedRun(await claimKeyed('w1'));
    expect([a, b]).toContain(first);
    // The key is full at limit 1, so its other released job waits.
    expect(await claimKeyed('w2')).toBeNull();
  });

  it('REQ-264: a held job is not a lease of its key, so a ready job of the key is still claimed', async () => {
    const parked = await bareRun();
    await tx((r) => r.jobs.enqueueAtIntake(parked, 0, true, { key: 'tenant-a', limit: 1 }));
    const ready = await keyedReady('tenant-a', 1);
    expect(claimedRun(await claimKeyed())).toBe(ready);
    expect(await job(parked)).toMatchObject({ state: 'parked', held: true });
  });

  it('REQ-264: a hold waiting on a job the keyed claim leases leaves the lease alone (C3a)', async () => {
    const id = await keyedReady('tenant-a', 1);
    const claim = heldClaim();
    expect(claimedRun(await claim.claimed)).toBe(id);
    const placing = hold();
    await someoneWaits();
    claim.commit();
    await claim.done;
    expect(await placing).toBe(0);
    expect(await job(id)).toMatchObject({
      state: 'leased',
      held: false,
      concurrency_key: 'tenant-a',
    });
  });

  it('REQ-264: a hold waiting on a job a contended keyed claim had locked parks it with its key (C3b)', async () => {
    const id = await keyedReady('tenant-a', 1);
    // Another claimer holds the key's lock, so this claim locks the job and returns contended.
    const other = await db.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('relay.concurrency:' || $1 || ':' || $2, 0))`,
        [DEFAULT_SCOPE.workspaceId, 'tenant-a'],
      );
      const claim = heldClaim();
      expect((await claim.claimed)?.kind).toBe('contended');
      const placing = hold();
      await someoneWaits();
      claim.commit();
      await claim.done;
      expect(await placing).toBe(1);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
    expect(await job(id)).toEqual({
      state: 'parked',
      held: true,
      concurrency_key: 'tenant-a',
      concurrency_limit: 1,
    });
  });
});
