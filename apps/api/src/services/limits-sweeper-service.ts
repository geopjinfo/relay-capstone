import type { CancelReason, OverLimitKey, RunRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { CancelService } from './cancel-service.js';

/** The sweeper's own audit source: no person and no request asked for these cancels. */
export const LIMITS_SOURCE: AuditSource = {
  actorType: 'system',
  actorId: null,
  channel: 'system',
  requestId: null,
  traceId: null,
};

export interface LimitsSweeperOptions {
  readonly uow: UnitOfWork<{ readonly runs: Pick<RunRepository, 'overLimits'> }>;
  /** The run cancel path, so a limit ends a run exactly as a person's cancel would (D-381). */
  readonly cancel: Pick<CancelService, 'cancel'>;
  /** A queued run never started this long after creation is cancelled; 0 turns that off. */
  readonly queueTtlSeconds: number;
  /** RELAY_INTAKE_HOLD (REQ-385): held runs don't expire, released ones count from release. */
  readonly intakeHold?: boolean;
  readonly everyMs: number;
  /** Runs per pass; a full pass goes again at once. */
  readonly batch: number;
  readonly log: Logger;
}

export interface LimitsSweeper {
  /** One pass: the runs it asked to cancel or ended. */
  sweep(): Promise<number>;
  start(): void;
  /** Stops the timer and waits for a pass in flight. */
  stop(): Promise<void>;
}

/** A pass reads at most this many batches, then waits for the next tick. */
const MAX_ROUNDS = 10;

/**
 * Enforces `limits.timeout_seconds` and the queue TTL (REQ-234, D-381). Each run is cancelled
 * through the cancel service, one transaction per run, with the limit as its reason: an unleased
 * run ends at once and its pending approval closes; a leased one is flagged, and its worker ends
 * it at the next checkpoint. Several apis may sweep at once: the cancel path locks the job row,
 * and a run already terminal or already flagged is simply skipped.
 */
export function createLimitsSweeper(opts: LimitsSweeperOptions): LimitsSweeper {
  let resumeAt: OverLimitKey | undefined;

  async function round(
    after: OverLimitKey | undefined,
  ): Promise<{ seen: number; acted: number; last: OverLimitKey | undefined }> {
    const due = await opts.uow.transaction(async ({ runs }) => ({
      ok: true,
      runs: await runs.overLimits({
        queueTtlSeconds: opts.queueTtlSeconds,
        limit: opts.batch,
        ...(after === undefined ? {} : { after }),
        ...(opts.intakeHold === true ? { intakeHold: true } : {}),
      }),
    }));
    let acted = 0;
    for (const { runId, reason } of due.runs) {
      if (await cancelOne(runId, reason)) acted += 1;
    }
    const last = due.runs.at(-1);
    return {
      seen: due.runs.length,
      acted,
      last: last === undefined ? after : { createdAt: last.createdAt, runId: last.runId },
    };
  }

  async function cancelOne(runId: string, reason: CancelReason): Promise<boolean> {
    try {
      const res = await opts.cancel.cancel(runId, opts.log, LIMITS_SOURCE, reason);
      if (res.ok) return true;
      // Ended or deleted between the scan and the lock: nothing left to enforce.
      if (res.error.code === 'run_already_terminal' || res.error.code === 'not_found') return false;
      opts.log.warn({ run_id: runId, reason, code: res.error.code }, 'limit cancel refused');
      return false;
    } catch (err: unknown) {
      // One run's failure must not stop the others; the next pass finds it again.
      opts.log.warn({ err, run_id: runId, reason }, 'limit cancel failed');
      return false;
    }
  }

  async function sweep(): Promise<number> {
    let total = 0;
    // Each round pages past the last, and a pass that stops early resumes there next time, so
    // runs that keep failing can never hide newer ones; the end of the list starts over.
    for (let i = 0; i < MAX_ROUNDS; i += 1) {
      const r = await round(resumeAt);
      total += r.acted;
      if (r.seen < opts.batch) {
        resumeAt = undefined;
        break;
      }
      resumeAt = r.last;
    }
    return total;
  }

  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<unknown> = Promise.resolve();

  function schedule(): void {
    if (!running) return;
    timer = setTimeout(() => {
      inFlight = sweep().then(
        () => {
          schedule();
        },
        (err: unknown) => {
          opts.log.warn({ err }, 'limits sweep failed');
          schedule();
        },
      );
    }, opts.everyMs);
  }

  return {
    sweep,
    start() {
      if (running) return;
      running = true;
      schedule();
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
