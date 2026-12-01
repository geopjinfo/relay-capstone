import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** The api's view of a workspace's retention setting (REQ-267). */
export interface RetentionRepository {
  /** Days a finished run is kept; null keeps every run (D-123), and so does no row. */
  runRetentionDays(): Promise<number | null>;
  /** Sets it; the value before, for the audit row. */
  setRunRetentionDays(days: number | null): Promise<number | null>;
}

export function createRetentionRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): RetentionRepository {
  const ws = scope.workspaceId;
  async function read(lock: boolean): Promise<number | null> {
    let q = db
      .selectFrom('workspace_retention')
      .select('run_retention_days')
      .where('workspace_id', '=', ws);
    if (lock) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    return row?.run_retention_days ?? null;
  }
  return {
    runRetentionDays: () => read(false),
    async setRunRetentionDays(days) {
      // The row first (null, as no row means), then locked: two admins changing it at once each
      // see the value the other left, the first change included.
      await db
        .insertInto('workspace_retention')
        .values({ workspace_id: ws, run_retention_days: null })
        .onConflict((oc) => oc.column('workspace_id').doNothing())
        .execute();
      const before = await read(true);
      await db
        .updateTable('workspace_retention')
        .set({ run_retention_days: days, updated_at: sql<Date>`now()` })
        .where('workspace_id', '=', ws)
        .execute();
      return before;
    },
  };
}
