import type { Logger } from '../observability/logger.js';

/** One read of the db package's DueByOrg, which the runner may not import. */
export interface OrgDueRead {
  readonly top: readonly { readonly orgId: string; readonly due: number }[];
  readonly other: number;
  /** The read ran out of budget, so orgs past it are missing and every value is a lower bound. */
  readonly partial: boolean;
}

export interface OrgDueSamplerDeps {
  /**
   * `dueByOrg(topN)` on the worker's pool, in its own short transaction; null when another
   * worker's read held the lock, and this pass is skipped.
   */
  readonly read: () => Promise<OrgDueRead | null>;
  /** The metrics' `orgDue`; null clears the gauge after a failed read. */
  readonly publish: (due: OrgDueRead | null) => void;
  readonly log: Logger;
}

export interface OrgDueSampler {
  /** Stops the timer and waits for a read in flight. Safe to call twice. */
  stop(): Promise<void>;
}

/** Due work per org moves on the scale of claims, and a 30 s read keeps the cost off scrapes. */
export const ORG_DUE_SAMPLE_MS = 30_000;

/**
 * Reads the top orgs' due work every `intervalMs` for relay_org_jobs_due (REQ-745), on a timer
 * rather than at scrape time, so scrapes never pay for a per-org count. A failed read is logged
 * and clears the gauge, so a stale ranking is never shown as current. A skipped pass (another
 * worker was reading at that moment) keeps the last values: that worker publishes a fresh read,
 * and dashboards take max by org_id across workers.
 */
export function startOrgDueSampler(intervalMs: number, deps: OrgDueSamplerDeps): OrgDueSampler {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> = Promise.resolve();

  const pass = async (): Promise<void> => {
    try {
      const due = await deps.read();
      if (due === null) return;
      if (due.partial) deps.log.warn('org due work read hit its budget; values are lower bounds');
      deps.publish(due);
    } catch (err) {
      deps.publish(null);
      deps.log.warn({ err }, 'org due work unavailable for metrics');
    }
  };

  // A throw inside pass's catch (publish or log) is logged here, never an unhandled rejection.
  const run = (): Promise<void> =>
    pass()
      .catch((err: unknown) => {
        deps.log.error({ err }, 'org due sampler pass failed');
      })
      .finally(schedule);
  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = run();
    }, intervalMs);
    timer.unref();
  };
  inFlight = run();

  return {
    stop: async () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await inFlight;
    },
  };
}
