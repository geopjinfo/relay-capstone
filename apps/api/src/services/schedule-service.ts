import type { Repositories, ScheduleRow, UnitOfWork } from '@relay/db';
import { nextFireAfter } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import type { TriggerRepositories, TriggerService } from './trigger-service.js';

/** How late a `catch_up: none` occurrence may fire before it counts as missed (REQ-233). */
export const SCHEDULE_GRACE_MS = 60_000;

/** How often each replica looks for due schedules; cron has minute granularity (REQ-233). */
export const SCHEDULER_POLL_MS = 5_000;

/** At most this many fires per poll, so one replica can't hold a backlog to itself. */
export const MAX_FIRES_PER_POLL = 25;

/** What one fire transaction did. */
export type FireOutcome =
  /** Nothing was due (or every due row is held by another replica). */
  | 'idle'
  /** A run was queued for the occurrence. */
  | 'fired'
  /** The occurrence already had its run; only the schedule moved on. */
  | 'duplicate'
  /** `overlap: skip` and the previous scheduled run is still live. */
  | 'skipped_overlap'
  /** `catch_up: none` and the occurrence is more than SCHEDULE_GRACE_MS late. */
  | 'missed'
  /** The trigger refused for good (e.g. 422 secret_missing); the occurrence is dropped. */
  | 'failed'
  /** A transient refusal (a publish in between, a key outage); rolled back, tried next poll. */
  | 'retry';

export interface ScheduleView extends ScheduleRow {
  readonly paused: boolean;
}

export interface ScheduleService {
  /** Claims one due schedule and fires or skips it, all in one transaction. */
  fireNext(log: Logger): Promise<FireOutcome>;
  get(workflowId: string): Promise<Result<ScheduleView>>;
  /** Stops firing; the next occurrence stays as it was. Audited when it changes anything. */
  pause(workflowId: string, log: Logger, source: AuditSource): Promise<Result<ScheduleView>>;
  /** Fires again from now: occurrences missed while paused are not caught up. */
  resume(workflowId: string, log: Logger, source: AuditSource): Promise<Result<ScheduleView>>;
}

type FireRepositories = TriggerRepositories & Pick<Repositories, 'schedules'>;

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
/** Refusals that a later poll can succeed at; anything else drops the occurrence. */
const TRANSIENT = new Set(['workflow_changed', 'secrets_unavailable']);

/** Pause and resume change when published work runs, so they are workflow actions (REQ-215). */
const scheduleTarget = (workflowId: string) =>
  ({ area: 'workflows', targetType: 'workflow', targetId: workflowId }) as const;
const view = (row: ScheduleRow): ScheduleView => ({ ...row, paused: row.pausedAt !== null });
const noSchedule = (id: string) =>
  fail<ScheduleView>('not_found', `Workflow ${id} has no schedule`);

export function createScheduleService(deps: {
  readonly uow: UnitOfWork<FireRepositories>;
  readonly triggers: Pick<TriggerService, 'scheduledIn'>;
  /** Counts each fire outcome; absent in tests that don't read it. */
  readonly onFire?: (outcome: Exclude<FireOutcome, 'idle'>) => void;
}): ScheduleService {
  const { uow } = deps;

  return {
    async fireNext(log) {
      const done = await uow.transaction<{ ok: boolean; outcome: FireOutcome }>(async (repos) => {
        const due = await repos.schedules.claimDue();
        if (due === null) return { ok: true, outcome: 'idle' };
        const { workflowId, nextFireAt: scheduledFor, now } = due;
        // Catch-up fires once: whatever else was missed, the next occurrence is after now.
        const next = nextFireAfter(due.cron, due.timezone, now);
        const fields = {
          workflow_id: workflowId,
          scheduled_for: scheduledFor.toISOString(),
          next_fire_at: next?.toISOString() ?? null,
        };
        let outcome: FireOutcome;
        if (due.catchUp === 'none' && now.getTime() - scheduledFor.getTime() > SCHEDULE_GRACE_MS) {
          outcome = 'missed';
        } else if (
          due.overlap === 'skip' &&
          // A plain read of the previous scheduled run; it is never locked (REQ-233).
          (await repos.schedules
            .previousRun(workflowId)
            .then((p) => p !== null && !TERMINAL.has(p.status)))
        ) {
          outcome = 'skipped_overlap';
        } else {
          const res = await deps.triggers.scheduledIn(repos, workflowId, scheduledFor, log);
          if (!res.ok) {
            if (TRANSIENT.has(res.error.code)) {
              log.warn({ ...fields, code: res.error.code }, 'schedule fire deferred');
              return { ok: false, outcome: 'retry' };
            }
            log.warn(
              { ...fields, code: res.error.code, message: res.error.message },
              'schedule fire refused',
            );
            outcome = 'failed';
          } else {
            outcome = res.value.replayed === true ? 'duplicate' : 'fired';
            log.info({ ...fields, run_id: res.value.runId, outcome }, 'schedule fired');
          }
        }
        if (outcome !== 'fired') log.info({ ...fields, outcome }, 'schedule occurrence not run');
        await repos.schedules.advance(workflowId, next, outcome === 'fired' ? now : null);
        return { ok: true, outcome };
      });
      if (done.outcome !== 'idle') deps.onFire?.(done.outcome);
      return done.outcome;
    },

    get: (workflowId) =>
      uow.transaction(async (repos) => {
        const row = await repos.schedules.get(workflowId);
        return row === null ? noSchedule(workflowId) : ok(view(row));
      }),

    pause: (workflowId, log, source) =>
      uow.transaction(async (repos) => {
        const before = await repos.schedules.get(workflowId);
        if (before === null) return noSchedule(workflowId);
        if (before.pausedAt !== null) return ok(view(before));
        await repos.schedules.setPaused(workflowId, true);
        const row = await repos.schedules.get(workflowId);
        if (row === null) return noSchedule(workflowId);
        await recordAudit(repos.audit, source, {
          ...scheduleTarget(workflowId),
          action: 'schedule_paused',
          summary: { next_fire_at: row.nextFireAt?.toISOString() ?? null },
        });
        log.info({ workflow_id: workflowId }, 'schedule paused');
        return ok(view(row));
      }),

    resume: (workflowId, log, source) =>
      uow.transaction(async (repos) => {
        const row = await repos.schedules.get(workflowId);
        if (row === null) return noSchedule(workflowId);
        if (row.pausedAt === null) return ok(view(row));
        const next = nextFireAfter(row.cron, row.timezone, await repos.schedules.now());
        await repos.schedules.setPaused(workflowId, false, next);
        await recordAudit(repos.audit, source, {
          ...scheduleTarget(workflowId),
          action: 'schedule_resumed',
          summary: { next_fire_at: next?.toISOString() ?? null },
        });
        log.info(
          { workflow_id: workflowId, next_fire_at: next?.toISOString() ?? null },
          'schedule resumed',
        );
        return ok(view({ ...row, pausedAt: null, nextFireAt: next }));
      }),
  };
}

/**
 * The scheduler loop (REQ-233): every replica runs one, with no leader. Each poll fires due
 * schedules until none is left or MAX_FIRES_PER_POLL, then waits `pollMs`. Errors are logged
 * and the loop goes on; the claim's SKIP LOCKED keeps replicas off each other's rows.
 */
export function startScheduler(
  service: Pick<ScheduleService, 'fireNext'>,
  opts: { readonly pollMs: number; readonly log: Logger },
): { stop(): Promise<void> } {
  const state: { stopping: boolean } = { stopping: false };
  const stopped = (): boolean => state.stopping;
  let wake: (() => void) | undefined;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref();
      wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  const loop = (async () => {
    while (!stopped()) {
      try {
        for (let i = 0; i < MAX_FIRES_PER_POLL && !stopped(); i += 1) {
          const outcome = await service.fireNext(opts.log);
          if (outcome === 'idle' || outcome === 'retry') break;
        }
      } catch (err) {
        opts.log.error({ err }, 'schedule poll failed');
      }
      if (!stopped()) await sleep(opts.pollMs);
    }
  })();
  return {
    async stop() {
      state.stopping = true;
      wake?.();
      await loop;
    },
  };
}
