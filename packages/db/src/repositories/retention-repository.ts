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
      // Locked, so two admins changing it at once each see the value the other left.
      const before = await read(true);
      await db
        .insertInto('workspace_retention')
        .values({ workspace_id: ws, run_retention_days: days })
        .onConflict((oc) =>
          oc
            .column('workspace_id')
            .doUpdateSet({ run_retention_days: days, updated_at: sql<Date>`now()` }),
        )
        .execute();
      return before;
    },
  };
}
