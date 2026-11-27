// A real worker process with a test run handler, for the kill -9 drill before the step
// service exists. Only this file and the tests that spawn it know about it; no config value
// or env var of the product selects it (SAD 13).
//
// Runs named in HOLD_RUN_IDS are held on their first claim until the process dies, like a
// step stuck in flight. Every other claim, reclaims included, finishes the job.
import { setTimeout as sleep } from 'node:timers/promises';
import { createDb, createPool, createRepositories, createUnitOfWork } from '@relay/db';
import { loadWorkerConfig } from '../../apps/worker/src/config.js';
import { createLogger } from '../../apps/worker/src/observability/logger.js';
import { createLeaseService } from '../../apps/worker/src/services/lease-service.js';
import { startWorker } from '../../apps/worker/src/worker.js';

const hold = new Set((process.env['HOLD_RUN_IDS'] ?? '').split(',').filter((s) => s !== ''));
const config = loadWorkerConfig(process.env);
const logger = createLogger(config.log);
const pool = createPool(config.database, {
  onIdleClientError: (err) => {
    logger.warn({ err }, 'idle database client failed');
  },
});
const uow = createUnitOfWork(createDb(pool), createRepositories, {
  onRollbackError: (err) => {
    logger.warn({ err }, 'rollback failed');
  },
  onDeadlockRetry: (err) => {
    logger.warn({ err }, 'deadlock, retrying transaction');
  },
});
const leases = createLeaseService(uow, config.lease, { log: logger });

const worker = startWorker(config, {
  leases,
  logger,
  runHandler: async (lease, ctx) => {
    if (hold.has(lease.runId) && !lease.reclaimed) {
      ctx.log.info('holding run');
      await sleep(3_600_000, undefined, { signal: ctx.signal }).catch(() => undefined);
      return;
    }
    await ctx.exclusive(
      () =>
        uow.transaction(async (repos) => {
          await repos.jobs.fence(lease);
          await repos.jobs.finish(lease);
          return { ok: true };
        }),
      { final: true },
    );
    ctx.log.info('run finished');
  },
});

process.once('SIGTERM', () => {
  void worker.stop().then(() => pool.end());
});
