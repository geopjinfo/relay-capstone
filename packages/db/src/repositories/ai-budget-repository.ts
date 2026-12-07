import { sql, type Kysely } from 'kysely';
import { RepositoryError } from '../errors.js';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

export type AiBudgetScope = 'workspace' | 'workflow' | 'run';

/** Which budget: the workspace's, a workflow's, or a run cap ('' for every workflow's runs). */
export interface AiBudgetKey {
  readonly scope: AiBudgetScope;
  readonly workflowId: string;
}

export interface AiBudget extends AiBudgetKey {
  /** Micro-dollars as digits. */
  readonly limitMicros: string;
  readonly updatedAt: Date;
  readonly updatedBy: string | null;
  /** Booked this calendar month (UTC) for a workspace or workflow budget; null for a run cap. */
  readonly spentMicros: string | null;
}

export interface AiBudgetRepository {
  /**
   * Serializes budget changes in the workspace for the rest of the transaction, so a nesting
   * check reads the set no other change can alter before commit, new rows included.
   */
  lock(): Promise<void>;
  list(): Promise<readonly AiBudget[]>;
  /** Sets the limit; the limit it replaced, or null for a new budget. */
  put(key: AiBudgetKey, limitMicros: string, by: string | null): Promise<string | null>;
  /** The limit it removed, or null when there was none. */
  remove(key: AiBudgetKey): Promise<string | null>;
  /** Whether the workspace has this workflow. */
  workflowExists(workflowId: string): Promise<boolean>;
  /** Where the current month started, UTC. */
  monthStart(): Promise<Date>;
}

export function createAiBudgetRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): AiBudgetRepository {
  const ws = scope.workspaceId;
  const month = sql<Date>`date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
  return {
    async lock() {
      // An advisory lock, not row locks: a check must also see budgets inserted meanwhile.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.ai_budgets:${ws}`}, 0))`.execute(
        db,
      );
    },

    async list() {
      const rows = await sql<{
        scope: AiBudgetScope;
        workflow_id: string;
        limit_micros: string;
        updated_at: Date;
        updated_by: string | null;
        spent: string | null;
      }>`
        SELECT b.scope, b.workflow_id, b.limit_micros::text, b.updated_at, b.updated_by,
               CASE WHEN b.scope = 'run' THEN NULL ELSE (
                 SELECT coalesce(sum(l.cost_micros), 0)::text FROM ai_cost_ledger l
                 WHERE l.workspace_id = b.workspace_id AND l.created_at >= ${month}
                   AND (b.scope = 'workspace' OR l.workflow_id = b.workflow_id)
               ) END AS spent
        FROM ai_budgets b
        WHERE b.workspace_id = ${ws}
        ORDER BY CASE b.scope WHEN 'workspace' THEN 0 WHEN 'workflow' THEN 1 ELSE 2 END,
                 b.workflow_id COLLATE "C"`.execute(db);
      return rows.rows.map((r) => ({
        scope: r.scope,
        workflowId: r.workflow_id,
        limitMicros: r.limit_micros,
        updatedAt: r.updated_at,
        updatedBy: r.updated_by,
        spentMicros: r.spent,
      }));
    },

    async put(key, limitMicros, by) {
      const before = await db
        .selectFrom('ai_budgets')
        .select(sql<string>`limit_micros::text`.as('limit'))
        .where('workspace_id', '=', ws)
        .where('scope', '=', key.scope)
        .where('workflow_id', '=', key.workflowId)
        .executeTakeFirst();
      await db
        .insertInto('ai_budgets')
        .values({
          workspace_id: ws,
          scope: key.scope,
          workflow_id: key.workflowId,
          limit_micros: limitMicros,
          updated_by: by,
        })
        .onConflict((oc) =>
          oc.columns(['workspace_id', 'scope', 'workflow_id']).doUpdateSet({
            limit_micros: limitMicros,
            updated_at: sql<Date>`now()`,
            updated_by: by,
          }),
        )
        .execute();
      return before?.limit ?? null;
    },

    async remove(key) {
      const row = await db
        .deleteFrom('ai_budgets')
        .where('workspace_id', '=', ws)
        .where('scope', '=', key.scope)
        .where('workflow_id', '=', key.workflowId)
        .returning(sql<string>`limit_micros::text`.as('limit'))
        .executeTakeFirst();
      return row?.limit ?? null;
    },

    async workflowExists(workflowId) {
      const row = await db
        .selectFrom('workflows')
        .select('id')
        .where('id', '=', workflowId)
        .where('workspace_id', '=', ws)
        .executeTakeFirst();
      return row !== undefined;
    },

    async monthStart() {
      const row = await sql<{ start: Date }>`SELECT ${month} AS start`.execute(db);
      const start = row.rows[0]?.start;
      if (start === undefined) throw new RepositoryError('unexpected_row', 'no month start');
      return start;
    },
  };
}
