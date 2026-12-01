import { DomainError } from '@relay/engine';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

const TERMINAL = ['succeeded', 'failed', 'cancelled'] as const;

export interface PurgeBatch {
  /** Runs deleted, with their steps, approvals, job and trigger keys. */
  readonly purged: number;
  /** Runs old enough that this batch left alone: a consumer hasn't passed their events, or
   * another transaction held their job or run row. The next pass tries them again. */
  readonly held: number;
  /** Whether the scan was full, so another batch may find more. */
  readonly full: boolean;
}

/**
 * Run retention's deletes (REQ-267, D-328). Built on a relay_purge connection: that role may
 * read and delete runs, steps, approvals and jobs of every workspace, and nothing else, so the
 * workspace is always named here.
 */
export interface PurgeRepository {
  /**
   * One batch, in the caller's transaction: up to `limit` finished runs of the workspace that
   * finished more than `olderThanDays` ago, oldest first, none with a live re-run or a change
   * feed event still pending. Job rows are locked first with SKIP LOCKED, then the runs, whose
   * terminal status is checked again under the lock; then they are deleted.
   */
  purgeBatch(olderThanDays: number, limit: number): Promise<PurgeBatch>;
}

export function createPurgeRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): PurgeRepository {
  const ws = scope.workspaceId;
  return {
    async purgeBatch(olderThanDays, limit) {
      if (!Number.isInteger(olderThanDays) || olderThanDays < 1)
        throw new DomainError('invalid_argument', 'olderThanDays must be a positive integer');
      if (!Number.isInteger(limit) || limit < 1)
        throw new DomainError('invalid_argument', 'limit must be a positive integer');
      // No lock yet: the candidates, and whether each has a job row to lock first.
      const candidates = await db
        .selectFrom('runs as r')
        .select('r.id')
        .where('r.workspace_id', '=', ws)
        .where('r.finished_at', 'is not', null)
        .where(
          'r.finished_at',
          '<',
          sql<Date>`now() - make_interval(days => ${olderThanDays}::integer)`,
        )
        .where('r.status', 'in', TERMINAL)
        // A re-run still going keeps its original (REQ-230): its trace links back to it.
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('runs as c')
                .select('c.id')
                .whereRef('c.rerun_of', '=', 'r.id')
                .where('c.status', 'not in', TERMINAL),
            ),
          ),
        )
        .orderBy('r.finished_at')
        .orderBy('r.id')
        .limit(limit)
        .execute();
      if (candidates.length === 0) return { purged: 0, held: 0, full: false };
      const ids = candidates.map((c) => c.id);
      const pending = await sql<{
        run_id: string;
      }>`SELECT relay_runs_with_pending_events(${ws}, ${ids}::text[]) AS run_id`.execute(db);
      const blocked = new Set(pending.rows.map((r) => r.run_id));
      const open = candidates.filter((c) => !blocked.has(c.id));
      // Job rows first, then runs, SKIP LOCKED, terminal status re-checked (D-067): a run a
      // worker, a cancel or a bulk action holds waits for a later pass.
      const openIds = open.map((c) => c.id);
      const runs =
        openIds.length === 0
          ? []
          : (
              await sql<{
                id: string;
              }>`SELECT relay_purge_lock(${ws}, ${openIds}::text[]) AS id`.execute(db)
            ).rows;
      const doomed = runs.map((r) => r.id);
      const res =
        doomed.length === 0
          ? { numDeletedRows: 0n }
          : await db
              .deleteFrom('runs')
              .where('id', 'in', doomed)
              .where('workspace_id', '=', ws)
              .executeTakeFirst();
      const purged = Number(res.numDeletedRows);
      return { purged, held: candidates.length - purged, full: candidates.length === limit };
    },
  };
}
