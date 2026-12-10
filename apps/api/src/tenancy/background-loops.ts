import type { Logger } from 'pino';
import { MAX_FIRES_PER_POLL, SCHEDULER_POLL_MS } from '../services/schedule-service.js';
import {
  AI_DRIFT_SWEEP_MS,
  APPROVAL_EXPIRY_SWEEP_MS,
  APPROVAL_REMINDER_SWEEP_MS,
  BULK_TICK_MS,
  CHILD_RUN_POLL_MS,
  INSIGHT_DIGEST_SWEEP_MS,
  SPEND_ANOMALY_SWEEP_MS,
  type WiredApi,
} from '../wiring.js';

// An archived workspace fires no schedules and sends no reminders or digests; the loops that
// finish or clean up what is already there (expiry, child runs, retention) still visit it.
const ACTIVE_ONLY: ReadonlySet<string> = new Set([
  'schedules',
  'approval_reminders',
  'spend_anomalies',
  'ai_drift',
  'insight_digests',
]);

/** The workspaces a loop visits on a pass: active ones only when the loop starts work. */
export function loopWorkspaces(
  loop: Pick<LoopSpec, 'activeOnly'>,
  lookup: {
    workspaceIds(): Promise<readonly string[]>;
    activeWorkspaceIds(): Promise<readonly string[]>;
  },
): () => Promise<readonly string[]> {
  return loop.activeOnly === true ? () => lookup.activeWorkspaceIds() : () => lookup.workspaceIds();
}

export interface LoopSpec {
  readonly name: string;
  readonly everyMs: number;
  readonly firstMs?: number;
  readonly run: () => Promise<unknown>;
  /** Skips archived workspaces: work that starts something new or tells people (D-2143). */
  readonly activeOnly?: boolean;
}

/**
 * The api's background work as one pass per workspace (REQ-715): each entry is what the
 * single-mode loop does on one tick, run by `perWorkspace` once for each workspace in turn.
 */
export function perWorkspaceLoops(
  wired: Pick<
    WiredApi,
    | 'scheduler'
    | 'bulkProcessor'
    | 'approvalExpiry'
    | 'approvalReminders'
    | 'childRuns'
    | 'spendAnomalies'
    | 'aiDrift'
    | 'insightDigests'
  >,
  extra: {
    readonly limitsSweeper: { sweep(): Promise<unknown> } | null;
    readonly retentionJob: { pass(): Promise<unknown> } | null;
    readonly limitsEveryMs: number | null;
    readonly retentionEveryMs: number | null;
    readonly log: Logger;
  },
): LoopSpec[] {
  const loops: LoopSpec[] = [];
  const add = (
    name: string,
    everyMs: number | null,
    run: (() => Promise<unknown>) | undefined,
    firstMs?: number,
  ) => {
    if (run !== undefined && everyMs !== null)
      loops.push({
        name,
        everyMs,
        run,
        ...(firstMs === undefined ? {} : { firstMs }),
        ...(ACTIVE_ONLY.has(name) ? { activeOnly: true } : {}),
      });
  };
  // As the services' own timers do: hourly jobs look within a minute of a start, so a restart
  // near midnight or on a Monday doesn't skip or delay a day's pass.
  const soon = (everyMs: number) => Math.min(everyMs, 60_000);
  const scheduler = wired.scheduler;
  add(
    'schedules',
    SCHEDULER_POLL_MS,
    scheduler === undefined
      ? undefined
      : async () => {
          for (let i = 0; i < MAX_FIRES_PER_POLL; i += 1) {
            if ((await scheduler.fireNext(extra.log)) === 'idle') break;
          }
        },
    0,
  );
  add('limits', extra.limitsEveryMs, extra.limitsSweeper?.sweep.bind(extra.limitsSweeper));
  add('bulk_actions', BULK_TICK_MS, wired.bulkProcessor?.tick.bind(wired.bulkProcessor));
  add(
    'approval_expiry',
    APPROVAL_EXPIRY_SWEEP_MS,
    wired.approvalExpiry?.sweep.bind(wired.approvalExpiry),
  );
  add(
    'approval_reminders',
    APPROVAL_REMINDER_SWEEP_MS,
    wired.approvalReminders?.sweep.bind(wired.approvalReminders),
  );
  add('child_runs', CHILD_RUN_POLL_MS, wired.childRuns?.pass.bind(wired.childRuns));
  add(
    'spend_anomalies',
    SPEND_ANOMALY_SWEEP_MS,
    wired.spendAnomalies?.sweep.bind(wired.spendAnomalies),
    soon(SPEND_ANOMALY_SWEEP_MS),
  );
  add(
    'ai_drift',
    AI_DRIFT_SWEEP_MS,
    wired.aiDrift?.sweep.bind(wired.aiDrift),
    soon(AI_DRIFT_SWEEP_MS),
  );
  add(
    'insight_digests',
    INSIGHT_DIGEST_SWEEP_MS,
    wired.insightDigests?.sweep.bind(wired.insightDigests),
    soon(INSIGHT_DIGEST_SWEEP_MS),
  );
  add('retention', extra.retentionEveryMs, extra.retentionJob?.pass.bind(extra.retentionJob));
  return loops;
}
