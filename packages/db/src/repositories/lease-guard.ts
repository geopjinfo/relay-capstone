import { sql, type Expression, type Kysely, type SqlBool } from 'kysely';
import { LeaseLostError, type Lease } from '@relay/engine';
import { RepositoryError } from '../errors.js';
import type { Database } from '../schema/tables.js';

/** Parses an int8 column that pg returns as a string. */
export function toSafeInt(value: string | number, column: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new RepositoryError(
      'unexpected_row',
      `${column} is not a safe integer: ${String(value)}`,
    );
  }
  return n;
}

/** A leased write that touched no row means the lease is gone; never retry it (SAD 10). */
export function requireLeasedRow(rowCount: number | bigint | undefined, lease: Lease): void {
  if (rowCount === undefined || Number(rowCount) === 0) {
    throw new LeaseLostError(lease.runId, lease.leaseVersion);
  }
}

/**
 * The second guard on every leased write after the fence (CODING_STANDARDS §9). Sound only
 * because the fence, the first statement of the checkpoint, already holds the job row lock.
 */
export function leaseHeld(lease: Lease): Expression<SqlBool> {
  return sql<SqlBool>`EXISTS (SELECT 1 FROM jobs WHERE jobs.run_id = ${lease.runId} AND jobs.lease_version = ${String(lease.leaseVersion)})`;
}

/** After a guarded write matched 0 rows: throws LeaseLostError if the lease is the reason. */
export async function requireLease(db: Kysely<Database>, lease: Lease): Promise<void> {
  const row = await db
    .selectNoFrom(sql<boolean>`${leaseHeld(lease)}`.as('held'))
    .executeTakeFirstOrThrow();
  if (!row.held) throw new LeaseLostError(lease.runId, lease.leaseVersion);
}
