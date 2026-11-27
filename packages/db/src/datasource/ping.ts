import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

export type PingOutcome =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'error'; readonly cause: unknown };

/**
 * The readiness probe's query (REQ-069). It settles only when the query does, so a caller that
 * shares it knows when the connection is free again; the caller adds its own deadline. pg can't
 * cancel a query, so the pool's query_timeout is what ends a slow one.
 */
export function pingDatabase(db: Kysely<Database>): Promise<PingOutcome> {
  return sql`select 1`
    .execute(db)
    .then((): PingOutcome => ({ ok: true }))
    .catch((cause: unknown): PingOutcome => ({ ok: false, reason: 'error', cause }));
}
