import type { Logger } from '../observability/logger.js';

export interface WebhookLoopDeps {
  /** One claim-and-send pass; the number of deliveries it claimed. */
  readonly pass: () => Promise<number>;
  /** One retention step; the number deleted. Absent for a loop with nothing to purge. */
  readonly purge?: () => Promise<number>;
  /** Claimed per pass: a full batch means more are due, so the next pass starts at once. */
  readonly batch: number;
  readonly pollMs: number;
  readonly purgeEveryMs: number;
  readonly log: Logger;
  /** What the logs call a pass; the eval runner (REQ-283) shares this timer. */
  readonly label?: string;
}

export interface WebhookLoop {
  /** Stops the timer and waits for the pass in flight. Safe to call twice. */
  stop(): Promise<void>;
}

/** After a failed pass, the pause grows to this. */
const MAX_BACKOFF_MS = 30_000;

/**
 * The outbound webhook sender's timer (REQ-237): passes every `pollMs`, back to back while
 * batches come back full, and a retention step every `purgeEveryMs`. A failed pass is logged and
 * retried with backoff; a delivery it held is taken again when its lease lapses.
 */
export function startWebhookLoop(deps: WebhookLoopDeps, now: () => number = Date.now): WebhookLoop {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  let failures = 0;
  let purgedAt = now();

  const pass = async (): Promise<number> => {
    try {
      if (deps.purge !== undefined && now() - purgedAt >= deps.purgeEveryMs) {
        purgedAt = now();
        const deleted = await deps.purge();
        if (deleted > 0) deps.log.info({ deleted }, 'old webhook deliveries deleted');
      }
      const claimed = await deps.pass();
      failures = 0;
      return claimed >= deps.batch ? 0 : deps.pollMs;
    } catch (err) {
      failures += 1;
      deps.log.warn({ err }, `${deps.label ?? 'webhook'} pass failed`);
      return Math.min(MAX_BACKOFF_MS, deps.pollMs * 2 ** failures);
    }
  };

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = pass().then(schedule);
    }, delayMs);
    timer.unref();
  };
  schedule(deps.pollMs);

  return {
    stop: async () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await inFlight;
    },
  };
}
