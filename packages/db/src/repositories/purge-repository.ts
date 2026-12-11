import { DomainError } from '@relay/engine';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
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
  /** One Prism batch for the workspace's request log (REQ-596); true when it may have more rows. */
  purgePrismBatch(olderThanDays: number | null, limit: number): Promise<boolean>;
  /** One run of the workspace, for an erase to explain itself; null when there is none. */
  runStatus(
    runId: string,
  ): Promise<{ readonly status: string; readonly workflowId: string } | null>;
  /**
   * Erasure (REQ-267 part two, D-329), in the caller's transaction: deletes those of `runIds`
   * that are finished runs of the workspace, whatever their age, under the same locks as a
   * purge batch. Pending change feed events don't hold a run back: an erasure request wins, and
   * an event carries ids and statuses, never the run's data. Returns the runs deleted; the rest
   * are held by another transaction or a live re-run, or not finished.
   */
  eraseRuns(runIds: readonly string[]): Promise<readonly string[]>;
  /**
   * Runs of the workspace whose stored data mentions `subject`, matched case-insensitively as a
   * substring of each JSON or text column: the run's input and error; each step's resolved
   * input, output, error and attempts (prompts and model replies included); each approval's
   * message and comment. Up to `limit` finished ones, oldest first, and a count of live ones.
   */
  findBySubject(
    subject: string,
    limit: number,
  ): Promise<{ readonly finished: readonly string[]; readonly live: number }>;
}

export function createPurgeRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): PurgeRepository {
  const ws = scope.workspaceId;

  // Job rows first, then runs, SKIP LOCKED, terminal status re-checked (D-067): a run a worker,
  // a cancel or a bulk action holds is left alone. Returns the runs deleted.
  async function lockAndDelete(ids: readonly string[]): Promise<readonly string[]> {
    if (ids.length === 0) return [];
    const locked = await sql<{
      id: string;
    }>`SELECT relay_purge_lock(${ws}, ${[...ids]}::text[]) AS id`.execute(db);
    const doomed = locked.rows.map((r) => r.id);
    if (doomed.length === 0) return [];
    const gone = await db
      .deleteFrom('runs')
      .where('id', 'in', doomed)
      .where('workspace_id', '=', ws)
      .returning('id')
      .execute();
    return gone.map((r) => r.id);
  }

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
      const purged = (await lockAndDelete(open.map((c) => c.id))).length;
      return { purged, held: candidates.length - purged, full: candidates.length === limit };
    },
    async purgePrismBatch(olderThanDays, limit) {
      // Relay can run before Prism's migrations. Call only after the trusted owner
      // controls the routine and the gateway cannot change objects in its schema.
      const found = await sql`
        SELECT
          coalesce(bool_or(p.pronargs = 3), false) AS scoped,
          coalesce(bool_or(p.pronargs = 2), false) AS legacy
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'prism' AND p.proname = 'purge_retention_batch'
          AND p.proowner = n.nspowner AND p.prosecdef
          -- An ungranted 0029 routine must not shadow the default workspace's old one.
          AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'prism_gateway'
              AND (n.nspowner = r.oid OR pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE'))
          )
          AND (
            (p.pronargs = 3
              AND p.proargtypes[0] = 'text'::pg_catalog.regtype
              AND p.proargtypes[1] = 'integer'::pg_catalog.regtype
              AND p.proargtypes[2] = 'integer'::pg_catalog.regtype)
            OR (p.pronargs = 2
              AND p.proargtypes[0] = 'integer'::pg_catalog.regtype
              AND p.proargtypes[1] = 'integer'::pg_catalog.regtype)
          )`.execute(db);
      const installed = z.object({ scoped: z.boolean(), legacy: z.boolean() }).parse(found.rows[0]);
      let result;
      if (installed.scoped) {
        // REQ-596: each workspace's pass applies its own retention to its own request log.
        result = await sql`
          SELECT prism.purge_retention_batch(
            ${ws}::text, ${olderThanDays}::integer, ${limit}::integer) AS full
        `.execute(db);
      } else if (installed.legacy && ws === DEFAULT_SCOPE.workspaceId) {
        // A gateway before its 0029 only knows the default workspace's log.
        result = await sql`
          SELECT prism.purge_retention_batch(${olderThanDays}::integer, ${limit}::integer) AS full
        `.execute(db);
      } else {
        return false;
      }
      return z.object({ full: z.boolean() }).parse(result.rows[0]).full;
    },

    async runStatus(runId) {
      const row = await db
        .selectFrom('runs')
        .select(['status', 'workflow_id'])
        .where('id', '=', runId)
        .where('workspace_id', '=', ws)
        .executeTakeFirst();
      return row === undefined ? null : { status: row.status, workflowId: row.workflow_id };
    },

    eraseRuns: (runIds) => lockAndDelete(runIds),

    async findBySubject(subject, limit) {
      if (subject.length === 0) throw new DomainError('invalid_argument', 'subject is empty');
      if (!Number.isInteger(limit) || limit < 1)
        throw new DomainError('invalid_argument', 'limit must be a positive integer');
      const has = (col: ReturnType<typeof sql.ref>) =>
        sql<boolean>`strpos(lower((${col})::text), lower(${subject}::text)) > 0`;
      const res = await sql<{ finished: string[]; live: number }>`
        WITH m AS (
          SELECT r.id, r.status, r.finished_at FROM runs r
           WHERE r.workspace_id = ${ws}
             AND (${has(sql.ref('r.input'))} OR ${has(sql.ref('r.error'))}
               OR ${has(sql`r.recovery_continuation->>'message'`)}
               OR EXISTS (SELECT 1 FROM steps st WHERE st.run_id = r.id
                   AND (${has(sql.ref('st.resolved_input'))} OR ${has(sql.ref('st.output'))}
                     OR ${has(sql.ref('st.error'))} OR ${has(sql.ref('st.attempts'))}
                     OR ${has(sql.ref('st.approval_message'))}))
               OR EXISTS (SELECT 1 FROM approvals a WHERE a.run_id = r.id
                   AND (${has(sql.ref('a.message'))} OR ${has(sql.ref('a.comment'))})))
        )
        SELECT
          (SELECT coalesce(array_agg(f.id ORDER BY f.finished_at, f.id), '{}')
             FROM (SELECT id, finished_at FROM m
                    WHERE status IN ('succeeded', 'failed', 'cancelled')
                    ORDER BY finished_at, id LIMIT ${limit}) f) AS finished,
          (SELECT count(*)::int FROM m
            WHERE status NOT IN ('succeeded', 'failed', 'cancelled')) AS live`.execute(db);
      const row = res.rows[0];
      return { finished: row?.finished ?? [], live: row?.live ?? 0 };
    },
  };
}
