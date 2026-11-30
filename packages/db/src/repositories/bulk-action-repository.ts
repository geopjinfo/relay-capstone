import { sql, type Kysely } from 'kysely';
import type { Database, RunStatusColumn } from '../schema/tables.js';
import { DomainError } from '@relay/engine';
import { RepositoryError } from '../errors.js';
import { checkRunFilter, runFilterWhere, type RunListFilter } from './run-repository.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

export type BulkActionKind = 'cancel' | 'rerun';
export type BulkActionStatus = 'queued' | 'running' | 'done' | 'stopped';
export type BulkItemOutcome = 'done' | 'skipped' | 'failed';

/** Who asked for a bulk action (REQ-215): its runs are audited as that requester. */
export interface BulkActionSource {
  readonly actorType: 'user' | 'api_key' | 'demo_token' | 'system';
  readonly actorId: string | null;
  readonly channel: 'console' | 'api' | 'cli' | 'scheduler' | 'system';
  readonly requestId: string | null;
  readonly traceId: string | null;
}

export interface NewBulkAction {
  readonly id: string;
  readonly action: BulkActionKind;
  /** The REQ-225 filter; the runs it matches now are frozen into the action. */
  readonly filter: RunListFilter & { readonly workflowId?: string };
  /** The filter as the request named it, stored for the audit trail and the progress view. */
  readonly filterJson: Readonly<Record<string, unknown>>;
  /** Re-run only. */
  readonly version: 'original' | 'current' | null;
  /** Only runs in one of these statuses are taken: live ones to cancel, finished to re-run. */
  readonly eligible: readonly RunStatusColumn[];
  /** More matches than this and nothing is created. */
  readonly maxRuns: number;
  readonly source: BulkActionSource;
}

export type CreateBulkOutcome =
  | { readonly kind: 'created'; readonly total: number }
  /** Another bulk action of the workspace is still queued or running. */
  | { readonly kind: 'active' }
  /** The filter matched more than `maxRuns`; the caller must roll back. */
  | { readonly kind: 'too_many' };

export interface BulkCounts {
  readonly pending: number;
  readonly done: number;
  readonly skipped: number;
  readonly failed: number;
}

export interface BulkAction {
  readonly id: string;
  readonly action: BulkActionKind;
  readonly filter: Readonly<Record<string, unknown>>;
  readonly version: 'original' | 'current' | null;
  readonly status: BulkActionStatus;
  readonly total: number;
  readonly counts: BulkCounts;
  readonly createdAt: Date;
  readonly finishedAt: Date | null;
}

/** One item, locked by this transaction, with what its action asks for. */
export interface ClaimedBulkItem {
  readonly bulkActionId: string;
  readonly runId: string;
  readonly action: BulkActionKind;
  readonly version: 'original' | 'current' | null;
  readonly attempts: number;
  readonly source: BulkActionSource;
}

export interface BulkItemResult {
  readonly outcome: BulkItemOutcome;
  readonly code?: string;
  readonly newRunId?: string;
}

export interface BulkActionRepository {
  /**
   * Inserts the action and freezes the runs its filter matches now (only `eligible` statuses),
   * oldest first, in one statement. Throws DomainError `invalid_argument` for a malformed filter.
   */
  create(action: NewBulkAction): Promise<CreateBulkOutcome>;
  get(id: string): Promise<BulkAction | null>;
  /**
   * Stops a queued or running action: its pending items are skipped as `bulk_stopped`. An item a
   * processor holds right now finishes first. Null when there is no such action; the action as
   * it now is otherwise (unchanged when it had already ended).
   */
  stop(id: string): Promise<{ readonly stopped: boolean } | null>;
  /**
   * The next pending item of a queued or running action, oldest action first, locked with SKIP
   * LOCKED so several api processes can work at once. Marks its action running.
   */
  claimNext(): Promise<ClaimedBulkItem | null>;
  /** Records an item's outcome; false when it already has one. */
  finishItem(bulkActionId: string, runId: string, result: BulkItemResult): Promise<boolean>;
  /**
   * Counts a transient failure and holds the item back `delaySeconds`; the new count, or null
   * when the item already has an outcome (stopped, or finished by another process meanwhile).
   */
  bumpAttempts(bulkActionId: string, runId: string, delaySeconds: number): Promise<number | null>;
  /** Marks every queued or running action with no pending item done; how many. */
  finishDrained(): Promise<number>;
}

const counts = (rows: readonly { outcome: BulkItemOutcome | null; n: string }[]): BulkCounts => {
  const of = (o: BulkItemOutcome | null): number =>
    Number(rows.find((r) => r.outcome === o)?.n ?? 0);
  return { pending: of(null), done: of('done'), skipped: of('skipped'), failed: of('failed') };
};

/** Bulk cancel and re-run (REQ-232, D-327); scoped to one workspace like every api repository. */
export function createBulkActionRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): BulkActionRepository {
  const ws = scope.workspaceId;
  return {
    async create(a) {
      checkRunFilter(a.filter);
      if (!Number.isInteger(a.maxRuns) || a.maxRuns < 1)
        throw new DomainError('invalid_argument', 'maxRuns must be a positive integer');
      // The one-active index makes a second active action a no-op instead of an error, so the
      // transaction stays usable and the caller can say why.
      const inserted = await db
        .insertInto('bulk_actions')
        .values({
          id: a.id,
          workspace_id: ws,
          action: a.action,
          filter: JSON.stringify(a.filterJson),
          version: a.version,
          total: 0,
          actor_type: a.source.actorType,
          actor_id: a.source.actorId,
          channel: a.source.channel,
          request_id: a.source.requestId,
          trace_id: a.source.traceId,
        })
        .onConflict((oc) =>
          oc.column('workspace_id').where('status', 'in', ['queued', 'running']).doNothing(),
        )
        .returning('id')
        .executeTakeFirst();
      if (inserted === undefined) return { kind: 'active' };
      if (a.eligible.length === 0) return { kind: 'created', total: 0 };
      const matched = db
        .selectFrom('runs')
        .select([
          sql<string>`${a.id}::text`.as('bulk_action_id'),
          'workspace_id',
          'id',
          sql<number>`(row_number() OVER (ORDER BY created_at, id) - 1)::integer`.as('seq'),
        ])
        .where('workspace_id', '=', ws)
        .where('status', 'in', a.eligible)
        .where((eb) => runFilterWhere(eb, a.filter))
        .orderBy('created_at')
        .orderBy('id')
        // One more than allowed says the filter matched too many, without counting them all.
        .limit(a.maxRuns + 1);
      const res = await db
        .insertInto('bulk_action_runs')
        .columns(['bulk_action_id', 'workspace_id', 'run_id', 'seq'])
        .expression(matched)
        .executeTakeFirst();
      const total = Number(res.numInsertedOrUpdatedRows ?? 0n);
      if (total > a.maxRuns) return { kind: 'too_many' };
      await db
        .updateTable('bulk_actions')
        .set({
          total,
          // Nothing to work: done at once, so the workspace isn't held by an empty action.
          ...(total === 0 ? { status: 'done', finished_at: sql<Date>`now()` } : {}),
        })
        .where('id', '=', a.id)
        .where('workspace_id', '=', ws)
        .execute();
      return { kind: 'created', total };
    },

    async get(id) {
      const row = await db
        .selectFrom('bulk_actions')
        .select([
          'id',
          'action',
          'filter',
          'version',
          'status',
          'total',
          'created_at',
          'finished_at',
        ])
        .where('id', '=', id)
        .where('workspace_id', '=', ws)
        .executeTakeFirst();
      if (row === undefined) return null;
      const rows = await db
        .selectFrom('bulk_action_runs')
        .select(['outcome', sql<string>`count(*)`.as('n')])
        .where('bulk_action_id', '=', id)
        .where('workspace_id', '=', ws)
        .groupBy('outcome')
        .execute();
      const filter = row.filter;
      if (typeof filter !== 'object' || filter === null || Array.isArray(filter))
        throw new RepositoryError('unexpected_row', `bulk action ${id} has a malformed filter`);
      return {
        id: row.id,
        action: row.action,
        filter: Object.fromEntries(Object.entries(filter)),
        version: row.version,
        status: row.status,
        total: row.total,
        counts: counts(rows),
        createdAt: row.created_at,
        finishedAt: row.finished_at,
      };
    },

    async stop(id) {
      const stopped = await db
        .updateTable('bulk_actions')
        .set({ status: 'stopped', finished_at: sql<Date>`now()` })
        .where('id', '=', id)
        .where('workspace_id', '=', ws)
        .where('status', 'in', ['queued', 'running'])
        .returning('id')
        .executeTakeFirst();
      if (stopped === undefined) {
        const exists = await db
          .selectFrom('bulk_actions')
          .select('id')
          .where('id', '=', id)
          .where('workspace_id', '=', ws)
          .executeTakeFirst();
        return exists === undefined ? null : { stopped: false };
      }
      // Waits for an item a processor holds, then sees it finished and leaves it.
      await db
        .updateTable('bulk_action_runs')
        .set({ outcome: 'skipped', code: 'bulk_stopped', done_at: sql<Date>`now()` })
        .where('bulk_action_id', '=', id)
        .where('workspace_id', '=', ws)
        .where('outcome', 'is', null)
        .execute();
      return { stopped: true };
    },

    async claimNext() {
      const row = await db
        .selectFrom('bulk_action_runs as i')
        .innerJoin('bulk_actions as a', (j) =>
          j.onRef('a.id', '=', 'i.bulk_action_id').onRef('a.workspace_id', '=', 'i.workspace_id'),
        )
        .select([
          'i.bulk_action_id',
          'i.run_id',
          'i.attempts',
          'a.action',
          'a.version',
          'a.status',
          'a.actor_type',
          'a.actor_id',
          'a.channel',
          'a.request_id',
          'a.trace_id',
        ])
        .where('i.workspace_id', '=', ws)
        .where('i.outcome', 'is', null)
        .where((eb) =>
          eb.or([eb('i.retry_after', 'is', null), eb('i.retry_after', '<=', sql<Date>`now()`)]),
        )
        .where('a.status', 'in', ['queued', 'running'])
        .orderBy('a.created_at')
        .orderBy('i.bulk_action_id')
        .orderBy('i.seq')
        .limit(1)
        .forUpdate(['i'])
        .skipLocked()
        .executeTakeFirst();
      if (row === undefined) return null;
      if (row.status === 'queued') {
        // SKIP LOCKED here too: another processor marking it running at the same moment holds
        // the row until its item commits, and either one marking it is enough.
        await db
          .updateTable('bulk_actions')
          .set({ status: 'running' })
          .where('id', 'in', (eb) =>
            eb
              .selectFrom('bulk_actions')
              .select('id')
              .where('id', '=', row.bulk_action_id)
              .where('workspace_id', '=', ws)
              .where('status', '=', 'queued')
              .forUpdate()
              .skipLocked(),
          )
          .execute();
      }
      return {
        bulkActionId: row.bulk_action_id,
        runId: row.run_id,
        action: row.action,
        version: row.version,
        attempts: row.attempts,
        source: {
          actorType: row.actor_type,
          actorId: row.actor_id,
          channel: row.channel,
          requestId: row.request_id,
          traceId: row.trace_id,
        },
      };
    },

    async finishItem(bulkActionId, runId, result) {
      const res = await db
        .updateTable('bulk_action_runs')
        .set({
          outcome: result.outcome,
          code: result.code ?? null,
          new_run_id: result.newRunId ?? null,
          done_at: sql<Date>`now()`,
        })
        .where('bulk_action_id', '=', bulkActionId)
        .where('run_id', '=', runId)
        .where('workspace_id', '=', ws)
        .where('outcome', 'is', null)
        .executeTakeFirst();
      return res.numUpdatedRows > 0n;
    },

    async bumpAttempts(bulkActionId, runId, delaySeconds) {
      const row = await db
        .updateTable('bulk_action_runs')
        .set((eb) => ({
          attempts: eb('attempts', '+', 1),
          retry_after: sql<Date>`now() + make_interval(secs => ${delaySeconds})`,
        }))
        .where('bulk_action_id', '=', bulkActionId)
        .where('run_id', '=', runId)
        .where('workspace_id', '=', ws)
        .where('outcome', 'is', null)
        .returning('attempts')
        .executeTakeFirst();
      return row?.attempts ?? null;
    },

    async finishDrained() {
      // SKIP LOCKED: a row another process holds (its first item marking it running) is left
      // for a later tick rather than waited on.
      const res = await db
        .updateTable('bulk_actions')
        .set({ status: 'done', finished_at: sql<Date>`now()` })
        .where('id', 'in', (eb) =>
          eb
            .selectFrom('bulk_actions as a')
            .select('a.id')
            .where('a.workspace_id', '=', ws)
            .where('a.status', 'in', ['queued', 'running'])
            .where((w) =>
              w.not(
                w.exists(
                  w
                    .selectFrom('bulk_action_runs as i')
                    .select('i.run_id')
                    .whereRef('i.bulk_action_id', '=', 'a.id')
                    .whereRef('i.workspace_id', '=', 'a.workspace_id')
                    .where('i.outcome', 'is', null),
                ),
              ),
            )
            .forUpdate()
            .skipLocked(),
        )
        .executeTakeFirst();
      return Number(res.numUpdatedRows);
    },
  };
}
