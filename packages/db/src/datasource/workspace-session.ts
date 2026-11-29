import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/**
 * The setting the workspace row-level security policies read (REQ-219, D-287). It is set
 * transaction-local, so it ends at COMMIT or ROLLBACK and can't leak to the next borrower of
 * the pooled connection.
 */
export const WORKSPACE_SETTING = 'relay.workspace_id';

/** Sets the workspace for the rest of the current transaction; outside one it does nothing lasting. */
export async function setWorkspace(executor: Kysely<Database>, workspaceId: string): Promise<void> {
  await sql`SELECT set_config(${WORKSPACE_SETTING}, ${workspaceId}, true)`.execute(executor);
}

/**
 * Runs `fn` in its own READ COMMITTED transaction acting in `workspaceId`, for a read outside a
 * unit of work (the pending-approvals gauge). It commits when `fn` resolves.
 */
export function withWorkspace<T>(
  db: Kysely<Database>,
  workspaceId: string,
  fn: (executor: Kysely<Database>) => Promise<T>,
): Promise<T> {
  return db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (trx) => {
      await setWorkspace(trx, workspaceId);
      return fn(trx);
    });
}
