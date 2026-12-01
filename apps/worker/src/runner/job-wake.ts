import type { Logger } from '../observability/logger.js';
import type { WorkerMetrics } from '../observability/metrics.js';

/** What a LISTEN session reports; the composition root binds it to the database. */
export interface WakeHooks {
  readonly onNotify: () => void;
  readonly onUp: () => void;
  readonly onDown: (err: unknown, retryInMs: number) => void;
}

export interface WakeSession {
  stop(): Promise<void>;
}

/**
 * REQ-236, D-338: a LISTEN session that wakes the poll loop when a job becomes claimable now.
 * Only a hint: the poll loop still polls, so a dropped session costs latency, never a run.
 */
export function startJobWake(
  listen: (hooks: WakeHooks) => WakeSession,
  deps: {
    readonly wake: () => void;
    readonly logger: Logger;
    readonly metrics?: Pick<WorkerMetrics, 'wakeListening' | 'wakeNotified'>;
  },
): WakeSession {
  const log = deps.logger.child({ component: 'job-wake' });
  deps.metrics?.wakeListening(false);
  return listen({
    onNotify: () => {
      deps.metrics?.wakeNotified();
      deps.wake();
    },
    onUp: () => {
      deps.metrics?.wakeListening(true);
      log.info('listening for job wake-ups');
    },
    onDown: (err, retryInMs) => {
      deps.metrics?.wakeListening(false);
      log.warn(
        { err, retry_in_ms: retryInMs },
        'job wake-up session lost; polling until it is back',
      );
    },
  });
}
