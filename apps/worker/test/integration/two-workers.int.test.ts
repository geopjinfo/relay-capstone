import type { Logger } from 'pino';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type UnitOfWork,
  type Repositories,
} from '@relay/db';
import type { Lease } from '@relay/engine';
import { LeaseLostError } from '@relay/engine';
import {
  insertQueuedRun,
  insertWorkflow,
  readJob,
  readRun,
  waitUntilLeaseExpired,
} from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { loadWorkerConfig, type WorkerConfig } from '../../src/config.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { startWorker, workerRetryPolicy } from '../../src/worker.js';

let db: TestDatabase;
let pools: { end(): Promise<void> }[] = [];
const silent: Logger = pino({ level: 'silent' });

function configFor(id: string, leaseMs = 2_000): WorkerConfig {
  return loadWorkerConfig({
    NODE_ENV: 'test',
    DATABASE_URL: db.url,
    WORKER_ID: id,
    WORKER_LEASE_MS: String(leaseMs),
    WORKER_HEARTBEAT_MS: String(Math.floor(leaseMs / 4)),
    WORKER_POLL_MS: '50',
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
  });
}

function wire(config: WorkerConfig): { uow: UnitOfWork<Repositories>; leases: LeaseService } {
  const pool = createPool(config.database, { onIdleClientError: () => undefined });
  pools.push(pool);
  const uow = createUnitOfWork(createDb(pool), createRepositories);
  return { uow, leases: createLeaseService(uow, config.lease, { log: silent }) };
}

async function finish(uow: UnitOfWork<Repositories>, lease: Lease): Promise<void> {
  await uow.transaction(async (repos) => {
    await repos.jobs.fence(lease);
    await repos.jobs.finish(lease);
    return { ok: true };
  });
}

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  pools = [];
  await db.drop();
});

describe('two workers on one database', { timeout: 30_000 }, () => {
  it('REQ-007: two polling workers claim disjoint runs and each queued run is claimed exactly once', async () => {
    const wf = await insertWorkflow(db.pool);
    const runIds = await Promise.all(
      Array.from({ length: 20 }, () => insertQueuedRun(db.pool, { workflowId: wf })),
    );
    const claimedBy = new Map<string, string[]>();
    const workers = ['w1', 'w2'].map((id) => {
      const config = configFor(id);
      const { uow, leases } = wire(config);
      return startWorker(config, {
        leases,
        logger: silent,
        retry: workerRetryPolicy(config),
        runHandler: async (lease) => {
          claimedBy.set(lease.runId, [...(claimedBy.get(lease.runId) ?? []), id]);
          // Hold briefly so both workers are inside a claim at the same time.
          await new Promise((r) => setTimeout(r, 20));
          await finish(uow, lease);
        },
      });
    });

    const deadline = Date.now() + 15_000;
    while (claimedBy.size < runIds.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await Promise.all(workers.map((w) => w.stop()));

    expect([...claimedBy.keys()].sort()).toEqual([...runIds].sort());
    for (const owners of claimedBy.values()) expect(owners).toHaveLength(1);
    const used = new Set([...claimedBy.values()].flat());
    expect(used).toEqual(new Set(['w1', 'w2']));
    for (const id of runIds)
      expect(await readJob(db.pool, id)).toMatchObject({ state: 'done', claims: 1 });
  });

  it('REQ-104: a worker stalled past its lease is stopped by the fence after another worker reclaims', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const a = wire(configFor('stalled-a', 1_000));
    const b = wire(configFor('fresh-b', 1_000));

    const leaseA = await a.leases.claim();
    expect(leaseA).toMatchObject({ runId, leaseVersion: 1, reclaimed: false });
    if (leaseA === null) throw new Error('A claimed nothing');

    // A stalls: no heartbeat, so its lease lapses on the database clock.
    await waitUntilLeaseExpired(db.pool, runId);
    const leaseB = await b.leases.claim();
    expect(leaseB).toMatchObject({ runId, leaseVersion: 2, reclaimed: true });
    if (leaseB === null) throw new Error('B claimed nothing');

    // A wakes up: its heartbeat and its checkpoint both match 0 rows.
    await expect(a.leases.heartbeat(leaseA)).rejects.toBeInstanceOf(LeaseLostError);
    await expect(finish(a.uow, leaseA)).rejects.toBeInstanceOf(LeaseLostError);
    expect(await readJob(db.pool, runId)).toMatchObject({
      state: 'leased',
      leaseOwner: 'fresh-b',
      leaseVersion: 2,
      claims: 2,
    });
    expect((await readRun(db.pool, runId)).reclaimCount).toBe(1);

    // B, the live holder, still advances the run.
    await b.leases.heartbeat(leaseB);
    await finish(b.uow, leaseB);
    expect((await readJob(db.pool, runId)).state).toBe('done');
  });

  it('REQ-065: a fence that waited on a reclaim at lease_version + 1 matches 0 rows and writes nothing', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const a = wire(configFor('slow-a', 1_000));
    const b = wire(configFor('claim-b', 1_000));
    const leaseA = await a.leases.claim();
    if (leaseA === null) throw new Error('A claimed nothing');
    await waitUntilLeaseExpired(db.pool, runId);

    // B's claim holds the job row lock while A's checkpoint fence queues behind it.
    let releaseClaim = (): void => undefined;
    const claimHeld = new Promise<void>((r) => (releaseClaim = r));
    let claimLocked = (): void => undefined;
    const lockTaken = new Promise<void>((r) => (claimLocked = r));
    const claimB = b.uow.transaction(async (repos) => {
      const outcome = await repos.jobs.claimNext('claim-b', 1_000);
      claimLocked();
      await claimHeld;
      return { ok: true, outcome };
    });
    await lockTaken;
    // Settled into a value at once: the fence can fail before claimB is awaited, and an
    // unobserved rejection in that gap is reported as unhandled.
    const fenceA = finish(a.uow, leaseA).then(
      () => 'committed',
      (err: unknown) => err,
    );
    await new Promise((r) => setTimeout(r, 200));
    releaseClaim();

    const claimed = await claimB;
    expect(claimed.outcome).toMatchObject({ lease: { runId, leaseVersion: 2 } });
    expect(await fenceA).toBeInstanceOf(LeaseLostError);
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'leased', leaseVersion: 2 });
  });
});
