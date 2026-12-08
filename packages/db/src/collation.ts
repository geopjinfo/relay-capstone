import type pg from 'pg';

export interface DatabaseCollation {
  readonly name: string;
  readonly provider: string;
  readonly collate: string;
  /** The libc version recorded when the database was made; null when that libc reported none. */
  readonly recorded: string | null;
  /** The version the server's libc reports now. */
  readonly actual: string | null;
}

/**
 * True when text indexes were built under a libc that reported no collation version (musl, the
 * old Alpine image) and are now read under one that does (glibc, the pgvector image). The two
 * sort en_US differently, so those indexes can miss rows until rebuilt. Postgres can't warn here
 * because it had no version to compare (D-1662).
 */
export function needsReindex(c: DatabaseCollation): boolean {
  return (
    c.provider === 'c' &&
    c.recorded === null &&
    c.actual !== null &&
    !/^(C|POSIX)($|\.)/i.test(c.collate)
  );
}

/**
 * Rebuilds the indexes of the current database once, after the server's libc changed under it,
 * and records the new collation version so it never runs again. Runs before migrations on the
 * migrate connection, outside any transaction (REINDEX DATABASE can't run in one).
 */
export async function reindexAfterLibcChange(
  client: pg.ClientBase,
  log: (message: string) => void,
): Promise<boolean> {
  const res = await client.query<{
    name: string;
    provider: string;
    collate: string;
    recorded: string | null;
    actual: string | null;
    superuser: boolean;
  }>(
    `SELECT datname AS name, datlocprovider AS provider, datcollate AS collate,
            datcollversion AS recorded, pg_database_collation_actual_version(d.oid) AS actual,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser
       FROM pg_database d WHERE datname = current_database()`,
  );
  const row = res.rows[0];
  if (row === undefined || !needsReindex(row)) return false;
  const db = client.escapeIdentifier(row.name);
  // Recording the version needs a superuser; fail before the long rebuild, not after it.
  if (!row.superuser)
    throw new Error(
      `the indexes of ${row.name} were built under a libc that sorts text differently and must be ` +
        `rebuilt; as a superuser run REINDEX DATABASE ${db}; then UPDATE pg_database SET ` +
        `datcollversion = pg_database_collation_actual_version(oid) WHERE datname = ` +
        `current_database(); and migrate again`,
    );
  log(
    `rebuilding indexes of ${row.name}: it was made under a libc with no collation version and ` +
      `the server's now reports ${row.actual ?? ''} (${row.collate}), so text indexes may be out of order`,
  );
  // Don't queue behind a long transaction with every later writer queued behind us.
  await client.query(`SET lock_timeout = '30s'`);
  try {
    await client.query(`REINDEX DATABASE ${db}`);
    // REFRESH COLLATION VERSION refuses to go from no version to one, so record it directly.
    await client.query(
      `UPDATE pg_database SET datcollversion = pg_database_collation_actual_version(oid)
        WHERE datname = current_database()`,
    );
  } finally {
    await client.query('RESET lock_timeout');
  }
  return true;
}
