// A real worker process with a test run handler, for the kill -9 drill before the step
// service exists. Only this file and the tests that spawn it know about it; no config value
// or env var of the product selects it (SAD 13).
//
// Runs named in HOLD_RUN_IDS are held on their first claim until the process dies or the
// drain aborts them, like a step stuck in flight; with HOLD_FOR_MS set, the hold ends after
// that long and the run finishes. Every other claim, reclaims included, finishes the job.
import { setTimeout as sleep } from 'node:timers/promises';
import { createDb, createPool, createRepositories, createUnitOfWork } from '@relay/db';
import { loadWorkerConfig } from '../../apps/worker/src/config.js';
import { createLogger } from '../../apps/worker/src/observability/logger.js';
import { onShutdownSignals } from '../../apps/worker/src/runner/shutdown.js';
import { createLeaseService } from '../../apps/worker/src/services/lease-service.js';
import { startWorker, workerRetryPolicy } from '../../apps/worker/src/worker.js';

const hold = new Set((process.env['HOLD_RUN_IDS'] ?? '').split(',').filter((s) => s !== ''));
const holdForMs = Number(process.env['HOLD_FOR_MS'] ?? '3600000');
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
  retry: workerRetryPolicy(config),
  runHandler: async (lease, ctx) => {
    if (hold.has(lease.runId) && !lease.reclaimed) {
      ctx.log.info('holding run');
      await sleep(holdForMs, undefined, { signal: ctx.signal }).catch(() => undefined);
      // Aborted: commit nothing, as a real step does (SAD 13.1.4).
      if (ctx.signal.aborted) return;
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

onShutdownSignals({ stop: () => worker.stop(), close: () => pool.end() }, logger);
