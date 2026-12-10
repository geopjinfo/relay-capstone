import type { AuditRepository, PurgeRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

const FINISHED = new Set(['succeeded', 'failed', 'cancelled']);
/** A held run is usually free within seconds: a worker's checkpoint or a cancel commits. */
const HELD_RETRY_SECONDS = 5;

export interface SubjectErasure {
  readonly erased: number;
  readonly held: number;
  readonly live: number;
  readonly more: boolean;
}

/** Erasure by run and by subject (REQ-267 part two, D-329). */
export interface ErasureService {
  eraseRun(runId: string, log: Logger, source: AuditSource): Promise<Result<{ runId: string }>>;
  eraseSubject(subject: string, log: Logger, source: AuditSource): Promise<Result<SubjectErasure>>;
}

export interface ErasureDeps {
  /** The purge role's unit of work (REQ-218); null when the api has no purge login. */
  readonly purgeUow: UnitOfWork<{
    readonly purge: Pick<PurgeRepository, 'runStatus' | 'eraseRuns' | 'findBySubject'>;
  }> | null;
  /** The api's own unit of work, for the audit rows. */
  readonly apiUow: UnitOfWork<{ readonly audit: Pick<AuditRepository, 'append'> }>;
  readonly workspaceId: WorkspaceRef;
  /** Runs one subject call erases at most (RELAY_PURGE_BATCH). */
  readonly batch: number;
}

const noPurgeLogin = <T>(): Result<T> =>
  fail(
    'retention_unavailable',
    'This api has no purge login (DATABASE_PURGE_URL), so nothing can be erased; ask the operator to set one',
  );

export function createErasureService(deps: ErasureDeps): ErasureService {
  // After the delete commits: the purge role can't write the audit table. The erasure is done
  // and can't be undone, so a failed audit write must not turn it into an error the caller
  // retries; it is logged at error level, with the ids and counts, for an operator to record.
  async function audited(
    log: Logger,
    source: AuditSource,
    action: string,
    targetType: string,
    targetId: string,
    summary: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    try {
      await deps.apiUow.transaction(async ({ audit }) => {
        await recordAudit(audit, source, { area: 'data', action, targetType, targetId, summary });
        return { ok: true };
      });
    } catch (err: unknown) {
      log.error(
        { err, action, target_type: targetType, target_id: targetId, summary },
        'erasure done but its audit row failed',
      );
    }
  }

  return {
    async eraseRun(runId, log, source) {
      const purgeUow = deps.purgeUow;
      if (purgeUow === null) return noPurgeLogin();
      const res = await purgeUow.transaction(async ({ purge }) => {
        const run = await purge.runStatus(runId);
        if (run === null) return fail<string>('not_found', `Run ${runId} not found`);
        if (!FINISHED.has(run.status)) {
          return fail<string>(
            'run_not_finished',
            `Run ${runId} is ${run.status}; cancel it or wait for it to end, then erase it`,
          );
        }
        const erased = await purge.eraseRuns([runId]);
        if (erased.length === 0) {
          // Locked by a worker, a cancel or a bulk action, or a re-run of it is still going.
          return {
            ok: false as const,
            error: {
              code: 'database_busy' as const,
              message: `Run ${runId} is in use or has a re-run still going; try again shortly`,
              retryAfterSeconds: HELD_RETRY_SECONDS,
            },
          };
        }
        return ok(run.workflowId);
      });
      if (!res.ok) return res;
      await audited(log, source, 'run_erased', 'run', runId, { workflow_id: res.value });
      log.info({ run_id: runId, workflow_id: res.value }, 'run erased');
      return ok({ runId });
    },

    async eraseSubject(subject, log, source) {
      const purgeUow = deps.purgeUow;
      if (purgeUow === null) return noPurgeLogin();
      const res = await purgeUow.transaction(async ({ purge }) => {
        const found = await purge.findBySubject(subject, deps.batch);
        const erased = await purge.eraseRuns(found.finished);
        // A recovery can copy matching data between the first scan and the run locks.
        const remaining = await purge.findBySubject(subject, deps.batch);
        const selected = new Set(found.finished);
        return ok({
          erased: erased.length,
          held: found.finished.length - erased.length,
          live: remaining.live,
          more: selected.size === deps.batch || remaining.finished.some((id) => !selected.has(id)),
        });
      });
      if (!res.ok) return res;
      // Counts only: the subject is personal data, and the trail is kept for years (REQ-215).
      const counts = {
        erased: res.value.erased,
        held: res.value.held,
        live: res.value.live,
        more: res.value.more,
      };
      await audited(
        log,
        source,
        'subject_erased',
        'workspace',
        workspaceOf(deps.workspaceId),
        counts,
      );
      log.info(counts, 'subject erased');
      return res;
    },
  };
}
