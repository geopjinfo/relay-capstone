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

/**
 * Whether the connected role skips the workspace policies: a superuser, a BYPASSRLS role or the
 * owner of the tenant tables. A multi-tenant api refuses to start on such a role (REQ-701).
 */
export async function roleBypassesRls(db: Kysely<Database>): Promise<boolean> {
  const res = await sql<{ bypass: boolean }>`
    SELECT r.rolsuper OR r.rolbypassrls OR pg_has_role(current_user, c.relowner, 'USAGE') AS bypass
      FROM pg_roles r, pg_class c
     WHERE r.rolname = current_user AND c.oid = 'workflows'::regclass`.execute(db);
  return res.rows[0]?.bypass !== false;
}
