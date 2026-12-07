import { retryPolicy, type RetryPolicy } from '@relay/engine';
import type { WorkerConfig } from './config.js';
import type { Logger } from './observability/logger.js';
import type { WorkerMetrics } from './observability/metrics.js';
import { startPollLoop } from './runner/poll-loop.js';
import type { RunHandler } from './services/run-handler.js';
import type { LeaseService } from './services/lease-service.js';

export interface WorkerDeps {
  readonly leases: LeaseService;
  readonly runHandler: RunHandler;
  readonly logger: Logger;
  /** The step service's policy, so a poison release backs off with the same numbers (D-071). */
  readonly retry: RetryPolicy;
  readonly metrics?: WorkerMetrics;
}

export interface RunningWorker {
  /** A job may be claimable now: claim without waiting out the poll interval (REQ-236). */
  wake(): void;
  /** Drains: stops claiming, waits up to WORKER_DRAIN_MS, releases the rest. Never ends the pool. */
  stop(): Promise<void>;
}

/** The one retry policy from HTTP_MAX_RETRIES, RETRY_BASE_MS and RETRY_CAP_MS (D-012, D-080). */
export function workerRetryPolicy(config: WorkerConfig): RetryPolicy {
  return retryPolicy({
    httpMaxRetries: config.engine.maxAttempts - 1,
    retryBaseMs: config.engine.retryBaseMs,
    retryCapMs: config.engine.retryCapMs,
  });
}

/** Starts the runner on already-built dependencies; main.ts and the test harness call it. */
export function startWorker(config: WorkerConfig, deps: WorkerDeps): RunningWorker {
  const loop = startPollLoop(
    {
      pollMs: config.runner.pollMs,
      wakeJitterMs: config.runner.wakeJitterMs,
      claimBatch: config.runner.claimBatch,
      concurrency: config.runner.concurrency,
      retry: deps.retry,
    },
    deps,
  );
  deps.logger.info(
    {
      lease_ms: config.lease.leaseMs,
      heartbeat_ms: config.lease.heartbeatMs,
      concurrency: config.runner.concurrency,
    },
    'worker started',
  );
  let stopped: Promise<void> | undefined;
  return {
    wake: () => {
      loop.wake();
    },
    stop: () => {
      stopped ??= loop.stop(config.runner.drainMs).then(() => {
        deps.logger.info('worker stopped');
      });
      return stopped;
    },
  };
}
