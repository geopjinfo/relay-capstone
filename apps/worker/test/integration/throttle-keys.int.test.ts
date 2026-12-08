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

// REQ-266 (D-1697, D-1698): workers on the keyed claim start at most a throttle key's limit per
// window, and hold the rest in the queue.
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
      { ...config.lease, features: ['concurrency_keys', 'throttle_keys'], concurrencyKeys: true },
      { log: silent },
    ),
  };
}

async function throttledRun(
  wf: string,
  key: string | null,
  limit: number,
  periodMs: number,
): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: wf });
  if (key !== null) {
    await db.pool.query(
      `UPDATE jobs SET throttle_key = $2, throttle_limit = $3, throttle_period_ms = $4
        WHERE run_id = $1`,
      [id, key, limit, periodMs],
    );
    await db.pool.query("UPDATE runs SET required_features = '{throttle_keys}' WHERE id = $1", [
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

async function windowsOf(key: string): Promise<number[]> {
  const res = await db.pool.query<{ starts: number }>(
    'SELECT starts FROM throttle_buckets WHERE throttle_key = $1 ORDER BY window_start',
    [key],
  );
  return res.rows.map((r) => r.starts);
}

/** Starts the workers and waits until every run of `wf` is done, or 30 s. */
async function runWorkers(
  ids: readonly string[],
  wf: string,
  onRun: (runId: string, worker: string) => void,
): Promise<void> {
  const workers = ids.map((id) => {
    const config = configFor(id);
    const { uow, leases } = wire(config);
    return startWorker(config, {
      leases,
      logger: silent,
      retry: workerRetryPolicy(config),
      runHandler: async (lease) => {
        onRun(lease.runId, id);
        await new Promise((r) => setTimeout(r, 20));
        await finish(uow, lease);
      },
    });
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const open = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM jobs j JOIN runs r ON r.id = j.run_id
        WHERE r.workflow_id = $1 AND j.state <> 'done'`,
      [wf],
    );
    if (open.rows[0]?.n === 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await Promise.all(workers.map((w) => w.stop()));
}

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  pools = [];
  await db.drop();
});

describe('workers on the throttled claim', { timeout: 60_000 }, () => {
  it('REQ-266: three workers start at most 5 runs of a key per 2 s window, and every run once', async () => {
    const wf = await insertWorkflow(db.pool);
    const runs = await Promise.all(
      Array.from({ length: 20 }, () => throttledRun(wf, 'vendor', 5, 2_000)),
    );
    const claimedBy = new Map<string, string[]>();
    await runWorkers(['w1', 'w2', 'w3'], wf, (runId, worker) => {
      claimedBy.set(runId, [...(claimedBy.get(runId) ?? []), worker]);
    });
    expect([...claimedBy.keys()].sort()).toEqual([...runs].sort());
    for (const owners of claimedBy.values()) expect(owners).toHaveLength(1);
    const windows = await windowsOf('vendor');
    expect(windows.reduce((a, b) => a + b, 0)).toBe(20);
    for (const starts of windows) expect(starts).toBeLessThanOrEqual(5);
    // 20 starts at 5 a window take at least four windows.
    expect(windows.length).toBeGreaterThanOrEqual(4);
    for (const id of runs)
      expect(await readJob(db.pool, id)).toMatchObject({ state: 'done', claims: 1 });
  });

  it('REQ-266: unthrottled runs are claimed promptly while a hot key fills its windows', async () => {
    const wf = await insertWorkflow(db.pool);
    const hot = await Promise.all(
      Array.from({ length: 30 }, () => throttledRun(wf, 'hot', 10, 2_000)),
    );
    const plain = await Promise.all(Array.from({ length: 6 }, () => throttledRun(wf, null, 0, 0)));
    // Behind the hot key in run_at order, so each claim walks past it first.
    await db.pool.query(
      "UPDATE jobs SET run_at = now() + interval '1 millisecond' WHERE run_id = ANY($1::text[])",
      [plain],
    );
    const started = Date.now();
    const claimedAt = new Map<string, number>();
    await runWorkers(['h1', 'h2', 'h3', 'h4'], wf, (runId) => {
      claimedAt.set(runId, Date.now() - started);
    });
    expect(claimedAt.size).toBe(hot.length + plain.length);
    for (const starts of await windowsOf('hot')) expect(starts).toBeLessThanOrEqual(10);
    const plainLatency = plain.map((id) => claimedAt.get(id) ?? Infinity);
    // Reported for the drill write-up (condition d of the SQL sign-off).
    console.info(`REQ-266 plain claim latency ms: ${plainLatency.join(', ')}`);
    for (const ms of plainLatency) expect(ms).toBeLessThan(3_000);
  });
});
