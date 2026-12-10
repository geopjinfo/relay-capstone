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

export interface LoopSpec {
  readonly name: string;
  readonly everyMs: number;
  readonly run: () => Promise<unknown>;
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
  const add = (name: string, everyMs: number | null, run: (() => Promise<unknown>) | undefined) => {
    if (run !== undefined && everyMs !== null) loops.push({ name, everyMs, run });
  };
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
  );
  add('ai_drift', AI_DRIFT_SWEEP_MS, wired.aiDrift?.sweep.bind(wired.aiDrift));
  add(
    'insight_digests',
    INSIGHT_DIGEST_SWEEP_MS,
    wired.insightDigests?.sweep.bind(wired.insightDigests),
  );
  add('retention', extra.retentionEveryMs, extra.retentionJob?.pass.bind(extra.retentionJob));
  return loops;
}
