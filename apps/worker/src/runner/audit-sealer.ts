import type { Logger } from '../observability/logger.js';

/** What one seal pass did; the db package's SealOutcome, which the runner may not import. */
export interface SealPass {
  readonly ran: boolean;
  readonly seals: number;
  readonly events: number;
}

export interface AuditSealerDeps {
  /** `sealAuditEvents` on the worker's pool; one sealer runs at a time across workers. */
  readonly seal: () => Promise<SealPass>;
  /** `ensureAuditPartitions`: this month and the next three exist before rows need them. */
  readonly ensurePartitions: () => Promise<number>;
  readonly log: Logger;
}

export interface AuditSealer {
  /** Stops the timer and waits for a pass in flight. Safe to call twice. */
  stop(): Promise<void>;
}

/** Partitions change monthly, so an hourly check is plenty and costs one query. */
export const PARTITION_CHECK_MS = 60 * 60 * 1000;

/**
 * Seals finished audit rows every `intervalMs` (REQ-215). It shares no lock with writers or the
 * run loop: a pass reads rows below its snapshot's xmin and appends seals. A failed pass is
 * logged and the next one retries the same range, so a row is sealed late, never skipped.
 */
export function startAuditSealer(
  intervalMs: number,
  deps: AuditSealerDeps,
  now: () => number = Date.now,
): AuditSealer {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  let partitionsCheckedAt = Number.NEGATIVE_INFINITY;

  const pass = async (): Promise<void> => {
    try {
      if (now() - partitionsCheckedAt >= PARTITION_CHECK_MS) {
        const created = await deps.ensurePartitions();
        partitionsCheckedAt = now();
        if (created > 0) deps.log.info({ created }, 'audit partitions created');
      }
      const out = await deps.seal();
      if (out.seals > 0) {
        deps.log.info({ seals: out.seals, events: out.events }, 'audit events sealed');
      }
    } catch (err) {
      deps.log.warn({ err }, 'audit seal pass failed');
    }
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = pass().finally(schedule);
    }, intervalMs);
    timer.unref();
  };
  // The first pass runs at once, so partitions exist from the worker's start.
  inFlight = pass().finally(schedule);

  return {
    stop: async () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await inFlight;
    },
  };
}
