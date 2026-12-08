import type { Lease } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type ClaimContended,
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

// REQ-264 (D-1694, D-1695): the keyed claim keeps a key's leased jobs at or under its limit.
let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let wf: string;

const FEATURES = ['concurrency_keys'];

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 8,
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
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

type Keyed = ClaimOutcome | ClaimContended | null;

async function keyedRun(
  key: string | null,
  limit: number | null,
  opts: { runAtOffsetMs?: number; features?: readonly string[] } = {},
): Promise<string> {
  const id = await insertQueuedRun(db.pool, {
    workflowId: wf,
    runAtOffsetMs: opts.runAtOffsetMs ?? 0,
  });
  await db.pool.query(
    'UPDATE jobs SET concurrency_key = $2, concurrency_limit = $3 WHERE run_id = $1',
    [id, key, limit],
  );
  await db.pool.query('UPDATE runs SET required_features = $2 WHERE id = $1', [
    id,
    opts.features ?? (key === null ? [] : FEATURES),
  ]);
  return id;
}

const claimKeyed = (owner = 'w1', leaseMs = 30_000, features = FEATURES): Promise<Keyed> =>
  uow
    .transaction(async (r) => ({ ok: true, c: await r.jobs.claimKeyed(owner, leaseMs, features) }))
    .then((x) => x.c);

function leaseOf(c: Keyed): Lease {
  if (c === null || c.kind !== 'claimed')
    throw new Error(`expected a claim, got ${JSON.stringify(c)}`);
  return c.lease;
}

/** A keyed claim held open before COMMIT until `release` is called. */
function heldClaim(owner: string): {
  readonly claimed: Promise<Keyed>;
  readonly done: Promise<unknown>;
  release: () => void;
} {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reportClaim: (claim: Keyed) => void = () => undefined;
  const claimed = new Promise<Keyed>((resolve) => {
    reportClaim = resolve;
  });
  const done = uow.transaction(async (r) => {
    const c = await r.jobs.claimKeyed(owner, 30_000, FEATURES);
    reportClaim(c);
    await gate;
    return { ok: true };
  });
  return {
    claimed,
    done,
    release: () => {
      release();
    },
  };
}

describe('keyed claim', () => {
  it('REQ-264: two concurrent claimers never lease more than the limit of one key', async () => {
    const a = await keyedRun('tenant-a', 1, { runAtOffsetMs: -2_000 });
    const b = await keyedRun('tenant-a', 1, { runAtOffsetMs: -1_000 });
    const first = heldClaim('w1');
    expect(leaseOf(await first.claimed).runId).toBe(a);
    // The first lease isn't committed, so the prefilter lets b through; the key lock stops it.
    expect(await claimKeyed('w2')).toEqual({ kind: 'contended' });
    first.release();
    await first.done;
    // Committed now: the prefilter skips b, and nothing else is due.
    expect(await claimKeyed('w2')).toBeNull();
    expect((await readJob(db.pool, b)).state).toBe('ready');
  });

  it('REQ-264: a key at its limit holds back only its own jobs; other keys and unkeyed jobs run past it', async () => {
    const held = await keyedRun('tenant-a', 1, { runAtOffsetMs: -9_000 });
    leaseOf(await claimKeyed('w1'));
    await keyedRun('tenant-a', 1, { runAtOffsetMs: -8_000 });
    const other = await keyedRun('tenant-b', 1, { runAtOffsetMs: -7_000 });
    const plain = await keyedRun(null, null, { runAtOffsetMs: -6_000 });
    expect(leaseOf(await claimKeyed('w2')).runId).toBe(other);
    expect(leaseOf(await claimKeyed('w3')).runId).toBe(plain);
    expect(await claimKeyed('w4')).toBeNull();
    expect((await readJob(db.pool, held)).leaseOwner).toBe('w1');
  });

  it('REQ-264: a limit of 2 leases two jobs of the key and no third', async () => {
    await keyedRun('tenant-a', 2, { runAtOffsetMs: -3_000 });
    await keyedRun('tenant-a', 2, { runAtOffsetMs: -2_000 });
    const third = await keyedRun('tenant-a', 2, { runAtOffsetMs: -1_000 });
    leaseOf(await claimKeyed('w1'));
    leaseOf(await claimKeyed('w2'));
    expect(await claimKeyed('w3')).toBeNull();
    expect((await readJob(db.pool, third)).state).toBe('ready');
  });

  it('REQ-264: an expired lease nobody reclaimed still holds its slot', async () => {
    // Only a worker with secret_refs can reclaim this one, so it stays leased past expiry.
    const stuck = await keyedRun('tenant-a', 1, {
      runAtOffsetMs: -2_000,
      features: ['concurrency_keys', 'secret_refs'],
    });
    leaseOf(await claimKeyed('w1', 50, ['concurrency_keys', 'secret_refs']));
    await waitUntilLeaseExpired(db.pool, stuck);
    const waiting = await keyedRun('tenant-a', 1, { runAtOffsetMs: -1_000 });
    expect(await claimKeyed('w2')).toBeNull();
    expect((await readJob(db.pool, waiting)).state).toBe('ready');
  });

  it('REQ-264: a fence after expiry racing a claim of the same key never leaves two leases', async () => {
    const a = await keyedRun('tenant-a', 1, { runAtOffsetMs: -2_000 });
    const lease = leaseOf(await claimKeyed('w1', 50));
    await waitUntilLeaseExpired(db.pool, a);
    const b = await keyedRun('tenant-a', 1, { runAtOffsetMs: -1_000 });
    // w1's checkpoint renews its expired lease and holds the row lock until COMMIT.
    let commit = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let fenced = (): void => undefined;
    const fencedAt = new Promise<void>((resolve) => {
      fenced = resolve;
    });
    const checkpoint = uow.transaction(async (r) => {
      await r.jobs.fence({ ...lease, leaseMs: 30_000 });
      fenced();
      await gate;
      return { ok: true };
    });
    await fencedAt;
    // The expired probe skips a (locked); b's key still counts a as leased.
    expect(await claimKeyed('w2')).toBeNull();
    commit();
    await checkpoint;
    const leased = await db.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM jobs WHERE concurrency_key = 'tenant-a' AND state = 'leased'",
    );
    expect(leased.rows[0]?.n).toBe(1);
    expect((await readJob(db.pool, b)).state).toBe('ready');
  });

  it('REQ-264: the expired job of a full key is reclaimed, handing its slot over', async () => {
    const a = await keyedRun('tenant-a', 1, { runAtOffsetMs: -2_000 });
    leaseOf(await claimKeyed('w1', 50));
    await waitUntilLeaseExpired(db.pool, a);
    await keyedRun('tenant-a', 1, { runAtOffsetMs: -1_000 });
    const again = await claimKeyed('w2');
    expect(leaseOf(again)).toMatchObject({ runId: a, reclaimed: true });
    expect((await readRun(db.pool, a)).reclaimCount).toBe(1);
    expect(await claimKeyed('w3')).toBeNull();
  });

  it('REQ-264: after a key’s limit is lowered, its new job waits without holding up other work', async () => {
    // Three jobs leased under the old limit of 5, then a run published with limit 1.
    for (let i = 0; i < 3; i += 1) {
      await keyedRun('tenant-a', 5, { runAtOffsetMs: -9_000 + i });
      leaseOf(await claimKeyed(`old${String(i)}`));
    }
    const lowered = await keyedRun('tenant-a', 1, { runAtOffsetMs: -5_000 });
    const other = await keyedRun('tenant-b', 1, { runAtOffsetMs: -4_000 });
    const plain = await keyedRun(null, null, { runAtOffsetMs: -3_000 });
    // The probe skips the lowered job, as the recount would refuse it, so the queue moves on.
    expect(leaseOf(await claimKeyed('w1')).runId).toBe(other);
    expect(leaseOf(await claimKeyed('w2')).runId).toBe(plain);
    expect(await claimKeyed('w3')).toBeNull();
    expect((await readJob(db.pool, lowered)).state).toBe('ready');
    // A job under the old, higher limit still fits beside the three.
    const raised = await keyedRun('tenant-a', 5, { runAtOffsetMs: -2_000 });
    expect(leaseOf(await claimKeyed('w4')).runId).toBe(raised);
  });

  it('REQ-264: a parked or finished run frees its slot', async () => {
    await keyedRun('tenant-a', 1, { runAtOffsetMs: -3_000 });
    const parked = leaseOf(await claimKeyed('w1'));
    const next = await keyedRun('tenant-a', 1, { runAtOffsetMs: -2_000 });
    expect(await claimKeyed('w2')).toBeNull();
    await uow.transaction(async (r) => {
      await r.jobs.fence(parked);
      await r.jobs.park(parked);
      return { ok: true };
    });
    const second = leaseOf(await claimKeyed('w2'));
    expect(second.runId).toBe(next);
    const last = await keyedRun('tenant-a', 1, { runAtOffsetMs: -1_000 });
    await uow.transaction(async (r) => {
      await r.jobs.fence(second);
      await r.jobs.finish(second);
      return { ok: true };
    });
    expect(leaseOf(await claimKeyed('w3')).runId).toBe(last);
  });

  it('REQ-264: a claim that loses the key lock reports contended and leaves the job ready', async () => {
    const a = await keyedRun('tenant-a', 3);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('relay.concurrency:' || 'ws_default' || ':' || 'tenant-a', 0))",
      );
      expect(await claimKeyed('w1')).toEqual({ kind: 'contended' });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect((await readJob(db.pool, a)).state).toBe('ready');
    expect(leaseOf(await claimKeyed('w1')).runId).toBe(a);
  });

  it('REQ-264: the flag-off claim never takes a keyed run, whose run needs concurrency_keys', async () => {
    const a = await keyedRun('tenant-a', 1);
    const plain = await uow.transaction(async (r) => ({
      ok: true,
      c: await r.jobs.claimNext('w1', 30_000, ['priority_credit']),
    }));
    expect(plain.c).toBeNull();
    expect((await readJob(db.pool, a)).state).toBe('ready');
  });

  it('REQ-264: enqueue stores the key and limit, and the check refuses half a pair', async () => {
    const id = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query('DELETE FROM jobs WHERE run_id = $1', [id]);
    await uow.transaction(async (r) => {
      await r.jobs.enqueue(id, 0, { key: 'tenant-a', limit: 4 });
      return { ok: true };
    });
    const row = await db.pool.query<{ concurrency_key: string; concurrency_limit: number }>(
      'SELECT concurrency_key, concurrency_limit FROM jobs WHERE run_id = $1',
      [id],
    );
    expect(row.rows[0]).toEqual({ concurrency_key: 'tenant-a', concurrency_limit: 4 });
    await expect(
      db.pool.query('UPDATE jobs SET concurrency_limit = NULL WHERE run_id = $1', [id]),
    ).rejects.toThrow(/jobs_concurrency_check/);
    await expect(
      db.pool.query('UPDATE jobs SET concurrency_limit = 1001 WHERE run_id = $1', [id]),
    ).rejects.toThrow(/jobs_concurrency_check/);
    await expect(
      db.pool.query('UPDATE jobs SET concurrency_key = NULL WHERE run_id = $1', [id]),
    ).rejects.toThrow(/jobs_concurrency_check/);
  });
});
