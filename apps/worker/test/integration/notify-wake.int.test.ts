import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  JOB_READY_CHANNEL,
  startListener,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { loadWorkerConfig } from '../../src/config.js';
import { startJobWake } from '../../src/runner/job-wake.js';
import { createLeaseService } from '../../src/services/lease-service.js';
import { startWorker, workerRetryPolicy } from '../../src/worker.js';

// REQ-236: with RELAY_NOTIFY_WAKE a worker on a long poll claims a new job at once.

const silent = pino({ level: 'silent' });
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

/** Schedule-to-start of `n` runs written one by one, `gapMs` apart, as the claim measured it. */
export async function measure(opts: {
  url: string;
  pool: TestDatabase['pool'];
  notify: boolean;
  pollMs: number;
  n: number;
  gapMs: number;
}): Promise<number[]> {
  const config = loadWorkerConfig({
    NODE_ENV: 'test',
    RELAY_PROFILE: 'production',
    RELAY_NOTIFY_WAKE: String(opts.notify),
    DATABASE_URL: opts.url,
    WORKER_ID: `wake-${String(opts.notify)}`,
    WORKER_POLL_MS: String(opts.pollMs),
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
  });
  const pool = createPool(config.database, { onIdleClientError: () => undefined });
  const uow = createUnitOfWork(createDb(pool), createRepositories);
  const waits: number[] = [];
  const leases = createLeaseService(uow, config.lease, {
    log: silent,
    metrics: {
      claimed: ({ waitedMs }) => waits.push(waitedMs),
      runEnded: () => undefined,
    },
  });
  const worker = startWorker(config, {
    leases,
    logger: silent,
    retry: workerRetryPolicy(config),
    runHandler: async (lease) => {
      await uow.transaction(async (repos) => {
        await repos.jobs.fence(lease);
        await repos.jobs.finish(lease);
        return { ok: true };
      });
    },
  });
  const listenOn = config.notifyWake;
  const wake =
    listenOn === null
      ? null
      : startJobWake((hooks) => startListener(listenOn, JOB_READY_CHANNEL, hooks), {
          wake: () => {
            worker.wake();
          },
          logger: silent,
        });
  try {
    const wf = await insertWorkflow(opts.pool);
    // Let the session connect and the first claims find nothing.
    await new Promise((r) => setTimeout(r, 500));
    for (let i = 0; i < opts.n; i += 1) {
      await insertQueuedRun(opts.pool, { workflowId: wf });
      await new Promise((r) => setTimeout(r, opts.gapMs));
    }
    const deadline = Date.now() + opts.pollMs * 2 + 5_000;
    while (waits.length < opts.n && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return waits;
  } finally {
    await wake?.stop();
    await worker.stop();
    await pool.end();
  }
}

describe('worker wake-up on NOTIFY', { timeout: 60_000 }, () => {
  it('REQ-236: a worker polling every 10 s claims each new run within half a second', async () => {
    const waits = await measure({
      url: db.url,
      pool: db.pool,
      notify: true,
      pollMs: 10_000,
      n: 8,
      gapMs: 150,
    });
    expect(waits).toHaveLength(8);
    for (const w of waits) expect(w).toBeLessThan(500);
  });
});
