import type {
  AuditRepository,
  OrgPlanRepository,
  PurgeBatch,
  PurgeRepository,
  RetentionRepository,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

/** The retention job's own audit source: no person and no request asked for the purge. */
export const RETENTION_SOURCE: AuditSource = {
  actorType: 'system',
  actorId: null,
  channel: 'system',
  requestId: null,
  traceId: null,
};

export interface RetentionRepos {
  readonly retention: RetentionRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/** The job's api repos: the org's plan (REQ-750) caps the workspace's retention (REQ-753). */
export interface RetentionJobRepos extends RetentionRepos {
  readonly plans: Pick<OrgPlanRepository, 'current'>;
}

/** The shorter of two retentions, where null keeps everything (REQ-753, D-2071). */
export function effectiveRetentionDays(
  workspaceDays: number | null,
  planDays: number | null,
): number | null {
  if (workspaceDays === null) return planDays;
  if (planDays === null) return workspaceDays;
  return Math.min(workspaceDays, planDays);
}

export interface RetentionSettingsView {
  readonly runRetentionDays: number | null;
}

/** A workspace's run retention (REQ-267, D-328): read and set by its admins. */
export interface RetentionService {
  get(): Promise<Result<RetentionSettingsView>>;
  set(
    days: number | null,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<RetentionSettingsView>>;
}

export function createRetentionService(deps: {
  readonly uow: UnitOfWork<RetentionRepos>;
  readonly workspaceId: WorkspaceRef;
  /** Whether the api has a purge login; without one a retention would never be applied. */
  readonly purgeConfigured: boolean;
}): RetentionService {
  return {
    async get() {
      const res = await deps.uow.transaction(async ({ retention }) => ({
        ok: true,
        days: await retention.runRetentionDays(),
      }));
      return ok({ runRetentionDays: res.days });
    },
    async set(days, log, source) {
      // Null is always accepted: it only stops purging. A number would be stored and then never
      // applied, and an admin would think old runs were going (D-328).
      if (days !== null && !deps.purgeConfigured) {
        return fail(
          'retention_unavailable',
          'This api has no purge login (DATABASE_PURGE_URL), so no run would be purged; ask the operator to set one',
        );
      }
      const res = await deps.uow.transaction(async ({ retention, audit }) => {
        const before = await retention.setRunRetentionDays(days);
        // Unchanged is still recorded: an admin confirmed the setting, and the row says so.
        await recordAudit(audit, source, {
          area: 'data',
          action: 'retention_changed',
          targetType: 'workspace',
          targetId: workspaceOf(deps.workspaceId),
          summary: { run_retention_days: { before, after: days } },
        });
        return { ok: true, before };
      });
      log.info({ before: res.before, after: days }, 'run retention changed');
      return ok({ runRetentionDays: days });
    },
  };
}

export interface RetentionJobOptions {
  /** The api's own unit of work: reads the settings and appends the audit rows. */
  readonly apiUow: UnitOfWork<RetentionJobRepos>;
  /** The purge role's unit of work (REQ-218): the only one that may delete runs. */
  readonly purgeUow: UnitOfWork<{ readonly purge: Pick<PurgeRepository, 'purgeBatch'> }>;
  readonly purgePrismBatch?: (days: number | null, limit: number) => Promise<boolean>;
  readonly workspaceId: WorkspaceRef;
  /** Runs per batch, one transaction each. */
  readonly batch: number;
  readonly everyMs: number;
  readonly log: Logger;
  readonly metrics?: { runsPurged(count: number): void };
}

export interface RetentionJob {
  /** One pass: the runs it deleted. */
  pass(): Promise<number>;
  start(): void;
  /** Stops the timer and waits for a batch in flight. */
  stop(): Promise<void>;
}

/** A pass runs at most this many batches, then waits for the next tick. */
export const RETENTION_MAX_ROUNDS = 20;

/**
 * Deletes the workspace's finished runs older than its retention (REQ-267, D-328), in batches of
 * one transaction each through the purge role. A run some other transaction holds, or one whose
 * change feed events a consumer hasn't passed, is left for a later pass. Each batch that deleted
 * anything gets one audit row; audit rows themselves are never deleted here (REQ-215b).
 */
export function createRetentionJob(opts: RetentionJobOptions): RetentionJob {
  let stopping = false;

  async function audited(
    days: number,
    from: { readonly workspaceDays: number | null; readonly planDays: number | null },
    b: PurgeBatch,
  ): Promise<void> {
    if (b.purged === 0) return;
    opts.metrics?.runsPurged(b.purged);
    // After the purge commits: the purge role can't write the audit table, so a crash between
    // the two loses this row but never a run that should have stayed (D-328).
    await opts.apiUow.transaction(async ({ audit }) => {
      await recordAudit(audit, RETENTION_SOURCE, {
        area: 'data',
        action: 'purge_batch',
        targetType: 'workspace',
        targetId: workspaceOf(opts.workspaceId),
        summary: {
          older_than_days: days,
          workspace_days: from.workspaceDays,
          plan_days: from.planDays,
          purged: b.purged,
          held: b.held,
        },
      });
      return { ok: true };
    });
  }

  // Its own transaction, so a bad plan can't take the workspace's own setting down with it: the
  // purge then runs at what the workspace's admins chose, as it did before plans existed.
  async function planRetentionDays(): Promise<number | null> {
    try {
      const res = await opts.apiUow.transaction(async ({ plans }) => ({
        ok: true,
        plan: await plans.current(),
      }));
      return res.plan?.limits.retention_days ?? null;
    } catch (err) {
      opts.log.error({ err }, 'org plan unreadable; retention uses the workspace setting only');
      return null;
    }
  }

  async function pass(): Promise<number> {
    const setting = await opts.apiUow.transaction(async ({ retention }) => ({
      ok: true,
      days: await retention.runRetentionDays(),
    }));
    const from = { workspaceDays: setting.days, planDays: await planRetentionDays() };
    const days = effectiveRetentionDays(from.workspaceDays, from.planDays);
    let total = 0;
    for (let i = 0; days !== null && i < RETENTION_MAX_ROUNDS && !stopping; i += 1) {
      const b = await opts.purgeUow.transaction(async ({ purge }) => ({
        ok: true,
        batch: await purge.purgeBatch(days, opts.batch),
      }));
      await audited(days, from, b.batch);
      total += b.batch.purged;
      // A short batch means the backlog is done; a full one with nothing deleted is all held.
      if (!b.batch.full || b.batch.purged === 0) break;
    }
    if (total > 0) opts.log.info({ purged: total, older_than_days: days }, 'runs purged');
    // Prism's fixed windows still apply when neither the workspace nor the plan sets a retention.
    if (opts.purgePrismBatch !== undefined) {
      for (let i = 0; i < RETENTION_MAX_ROUNDS && !stopping; i += 1) {
        if (!(await opts.purgePrismBatch(days, opts.batch))) break;
      }
    }
    return total;
  }

  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<unknown> = Promise.resolve();

  function schedule(): void {
    if (!running) return;
    timer = setTimeout(() => {
      inFlight = pass().then(
        () => {
          schedule();
        },
        (err: unknown) => {
          opts.log.warn({ err }, 'retention pass failed');
          schedule();
        },
      );
    }, opts.everyMs);
  }

  return {
    pass,
    start() {
      if (running) return;
      running = true;
      stopping = false;
      schedule();
    },
    async stop() {
      running = false;
      stopping = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
