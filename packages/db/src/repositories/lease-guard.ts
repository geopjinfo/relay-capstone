import { sql, type Expression, type SqlBool } from 'kysely';
import { LeaseLostError, type Lease } from '@relay/engine';
import { RepositoryError } from '../errors.js';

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
