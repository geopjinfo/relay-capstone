import type { Logger } from 'pino';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import type { Lease } from '@relay/engine';
import { insertQueuedRun, insertWorkflow, readJob } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { loadWorkerConfig, type WorkerConfig } from '../../src/config.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { startWorker, workerRetryPolicy } from '../../src/worker.js';

// REQ-264 (D-1694, D-1695): workers on the keyed claim keep each key at or under its limit.
let db: TestDatabase;
let pools: { end(): Promise<void> }[] = [];
const silent: Logger = pino({ level: 'silent' });

function configFor(id: string): WorkerConfig {
  return loadWorkerConfig({
    NODE_ENV: 'test',
    DATABASE_URL: db.url,
    WORKER_ID: id,
    WORKER_LEASE_MS: '5000',
    WORKER_HEARTBEAT_MS: '1000',
    WORKER_POLL_MS: '50',
    WORKER_CONCURRENCY: '3',
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
  });
}

function wire(config: WorkerConfig): { uow: UnitOfWork<Repositories>; leases: LeaseService } {
  const pool = createPool(config.database, { onIdleClientError: () => undefined });
  pools.push(pool);
  const uow = createUnitOfWork(createDb(pool), createRepositories);
  return {
    uow,
    leases: createLeaseService(
      uow,
      { ...config.lease, features: ['concurrency_keys'], concurrencyKeys: true },
      { log: silent },
    ),
  };
}

async function keyedRun(wf: string, key: string | null, limit: number | null): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: wf });
  if (key !== null) {
    await db.pool.query(
      'UPDATE jobs SET concurrency_key = $2, concurrency_limit = $3 WHERE run_id = $1',
      [id, key, limit],
    );
    await db.pool.query("UPDATE runs SET required_features = '{concurrency_keys}' WHERE id = $1", [
      id,
    ]);
  }
  return id;
}

async function finish(uow: UnitOfWork<Repositories>, lease: Lease): Promise<void> {
  await uow.transaction(async (repos) => {
    await repos.jobs.fence(lease);
    await repos.jobs.finish(lease);
    return { ok: true };
  });
}

async function leasedOf(key: string): Promise<number> {
  const res = await db.pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM jobs WHERE concurrency_key = $1 AND state = 'leased'",
    [key],
  );
  return res.rows[0]?.n ?? 0;
}

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  pools = [];
  await db.drop();
});

describe('workers on the keyed claim', { timeout: 60_000 }, () => {
  it('REQ-264: three workers never hold more than a key’s limit, and every run is claimed once', async () => {
    const wf = await insertWorkflow(db.pool);
    const keyA = await Promise.all(Array.from({ length: 12 }, () => keyedRun(wf, 'tenant-a', 2)));
    const keyB = await Promise.all(Array.from({ length: 6 }, () => keyedRun(wf, 'tenant-b', 1)));
    const plain = await Promise.all(Array.from({ length: 6 }, () => keyedRun(wf, null, null)));
    const all = [...keyA, ...keyB, ...plain];
    const keyOf = new Map<string, string>([
      ...keyA.map((id) => [id, 'tenant-a'] as const),
      ...keyB.map((id) => [id, 'tenant-b'] as const),
    ]);
    const live = new Map<string, number>();
    const peak = new Map<string, number>();
    let dbPeakA = 0;
    let dbPeakB = 0;
    const claimedBy = new Map<string, string[]>();
    const workers = ['w1', 'w2', 'w3'].map((id) => {
      const config = configFor(id);
      const { uow, leases } = wire(config);
      return startWorker(config, {
        leases,
        logger: silent,
        retry: workerRetryPolicy(config),
        runHandler: async (lease) => {
          claimedBy.set(lease.runId, [...(claimedBy.get(lease.runId) ?? []), id]);
          const key = keyOf.get(lease.runId);
          if (key !== undefined) {
            live.set(key, (live.get(key) ?? 0) + 1);
            peak.set(key, Math.max(peak.get(key) ?? 0, live.get(key) ?? 0));
          }
          // Sample the table while holding the lease, so overlapping holders would show.
          dbPeakA = Math.max(dbPeakA, await leasedOf('tenant-a'));
          dbPeakB = Math.max(dbPeakB, await leasedOf('tenant-b'));
          await new Promise((r) => setTimeout(r, 40));
          if (key !== undefined) live.set(key, (live.get(key) ?? 1) - 1);
          await finish(uow, lease);
        },
      });
    });

    const deadline = Date.now() + 30_000;
    while (claimedBy.size < all.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await Promise.all(workers.map((w) => w.stop()));

    expect([...claimedBy.keys()].sort()).toEqual([...all].sort());
    for (const owners of claimedBy.values()) expect(owners).toHaveLength(1);
    expect(peak.get('tenant-a')).toBeLessThanOrEqual(2);
    expect(peak.get('tenant-b')).toBe(1);
    expect(dbPeakA).toBeLessThanOrEqual(2);
    expect(dbPeakB).toBeLessThanOrEqual(1);
    // The limit was reached, so the test did contend for it.
    expect(peak.get('tenant-a')).toBe(2);
    for (const id of all)
      expect(await readJob(db.pool, id)).toMatchObject({ state: 'done', claims: 1 });
  });

  it('REQ-264: unkeyed runs behind a hot key are not held a poll interval each by lost key locks', async () => {
    const wf = await insertWorkflow(db.pool);
    // The hot key is at the head of run_at order and never fills, so every claim contends on it.
    const hot = await Promise.all(Array.from({ length: 30 }, () => keyedRun(wf, 'hot', 1000)));
    const plain = await Promise.all(Array.from({ length: 6 }, () => keyedRun(wf, null, null)));
    await db.pool.query(
      "UPDATE jobs SET run_at = now() + interval '1 second' WHERE run_id = ANY($1::text[])",
      [plain],
    );
    const claimedAt = new Map<string, number>();
    const started = Date.now();
    const workers = ['h1', 'h2', 'h3', 'h4'].map((id) => {
      const config = configFor(id);
      const { uow, leases } = wire(config);
      return startWorker(config, {
        leases,
        logger: silent,
        retry: workerRetryPolicy(config),
        runHandler: async (lease) => {
          claimedAt.set(lease.runId, Date.now() - started);
          await new Promise((r) => setTimeout(r, 30));
          await finish(uow, lease);
        },
      });
    });
    const deadline = Date.now() + 30_000;
    while (claimedAt.size < hot.length + plain.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await Promise.all(workers.map((w) => w.stop()));
    expect(claimedAt.size).toBe(hot.length + plain.length);
    // Due one second in; 12 slots and 30 ms per hot run clear the hot key well inside that.
    for (const id of plain) expect(claimedAt.get(id)).toBeLessThan(3_000);
  });
});
