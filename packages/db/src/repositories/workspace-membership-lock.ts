import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/** Acquire before membership writes and keep it through the transaction. */
export async function lockWorkspaceMembers(
  db: Kysely<Database>,
  workspaceId: string,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended('relay.members:' || ${workspaceId}, 0))`.execute(
    db,
  );
}
