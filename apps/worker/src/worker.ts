import { retryPolicy } from '@relay/engine';
import type { WorkerConfig } from './config.js';
import type { Logger } from './observability/logger.js';
import { startPollLoop } from './runner/poll-loop.js';
import type { RunHandler } from './runner/run-handler.js';
import type { LeaseService } from './services/lease-service.js';

export interface WorkerDeps {
  readonly leases: LeaseService;
  readonly runHandler: RunHandler;
  readonly logger: Logger;
}

export interface RunningWorker {
  /** Stops claiming and waits for held runs to settle. Never ends the pool; main.ts does. */
  stop(): Promise<void>;
}

/** Starts the runner on already-built dependencies; main.ts and the test harness call it. */
export function startWorker(config: WorkerConfig, deps: WorkerDeps): RunningWorker {
  const loop = startPollLoop(
    {
      pollMs: config.runner.pollMs,
      concurrency: config.runner.concurrency,
      retry: retryPolicy({
        httpMaxRetries: config.engine.maxAttempts - 1,
        retryBaseMs: config.engine.retryBaseMs,
        retryCapMs: config.engine.retryCapMs,
      }),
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
    stop: () => {
      stopped ??= loop.stop().then(() => {
        deps.logger.info('worker stopped');
      });
      return stopped;
    },
  };
}
