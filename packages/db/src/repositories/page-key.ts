import { sql, type RawBuilder } from 'kysely';
import { RepositoryError } from '../errors.js';

/**
 * Where a keyset page ends: `createdAt` is UTC text with microseconds, the precision Postgres
 * stores, so two rows in the same millisecond still page apart (D-170).
 */
export interface PageKey {
  readonly createdAt: string;
  readonly id: string;
}

const KEY_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** True for the microsecond UTC text the lists emit; the round trip rejects 2026-02-30. */
export function isKeyTime(createdAt: string): boolean {
  // Postgres has no year 0, though Date accepts it.
  if (!KEY_TIME.test(createdAt) || createdAt.startsWith('0000')) return false;
  const ms = `${createdAt.slice(0, 23)}Z`;
  const parsed = new Date(ms);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === ms;
}

/** Checks a decoded cursor's parts, so a forged one is a 400, not a cast error in Postgres. */
export function toPageKey(createdAt: string, id: string, idFormat: RegExp): PageKey | null {
  return isKeyTime(createdAt) && idFormat.test(id) ? { createdAt, id } : null;
}

/** `created_at` as key text, selected beside each row. */
export const createdKey = (column: string): RawBuilder<string> =>
  sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A key the next call would refuse would strand the client on this page, so fail here. */
export function emitKey(createdAt: string, id: string, idFormat: RegExp, table: string): PageKey {
  const key = toPageKey(createdAt, id, idFormat);
  if (key === null)
    throw new RepositoryError('unexpected_row', `${table} row ${id} has no valid page key`);
  return key;
}
