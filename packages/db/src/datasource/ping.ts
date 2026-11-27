import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

export type PingOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'timeout' }
  | { readonly ok: false; readonly reason: 'error'; readonly cause: unknown };

/**
 * The readiness probe's query (REQ-069), bounded by `timeoutMs`. pg can't cancel a query, so on
 * a timeout the pool's own query_timeout still ends it later.
 */
export async function pingDatabase(db: Kysely<Database>, timeoutMs: number): Promise<PingOutcome> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<PingOutcome>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, reason: 'timeout' });
    }, timeoutMs);
  });
  const answered = sql`select 1`
    .execute(db)
    .then((): PingOutcome => ({ ok: true }))
    .catch((cause: unknown): PingOutcome => ({ ok: false, reason: 'error', cause }));
  try {
    return await Promise.race([answered, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
