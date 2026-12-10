import type { Logger } from '../observability/logger.js';

/** One read of the db package's DueByOrg, which the runner may not import. */
export interface OrgDueRead {
  readonly top: readonly { readonly orgId: string; readonly due: number }[];
  readonly other: number;
}

export interface OrgDueSamplerDeps {
  /** `dueByOrg(topN)` on the worker's pool, in its own short transaction. */
  readonly read: () => Promise<OrgDueRead>;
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
 * and clears the gauge, so a stale ranking is never shown as current.
 */
export function startOrgDueSampler(intervalMs: number, deps: OrgDueSamplerDeps): OrgDueSampler {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> = Promise.resolve();

  const pass = async (): Promise<void> => {
    try {
      deps.publish(await deps.read());
    } catch (err) {
      deps.publish(null);
      deps.log.warn({ err }, 'org due work unavailable for metrics');
    }
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = pass().finally(schedule);
    }, intervalMs);
    timer.unref();
  };
  inFlight = pass().finally(schedule);

  return {
    stop: async () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await inFlight;
    },
  };
}
