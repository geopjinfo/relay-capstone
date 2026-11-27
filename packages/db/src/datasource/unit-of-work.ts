import type { Kysely } from 'kysely';
import { DatabaseFailureError } from '@relay/engine';
import { isDatabaseFailure, sqlState } from '../errors.js';
import type { Database } from '../schema/tables.js';

/** What a transaction callback returns: `ok: false` rolls back, like a thrown error. */
export interface Outcome {
  readonly ok: boolean;
}

export interface UnitOfWork<R> {
  /**
   * Runs `fn` in one READ COMMITTED transaction with repositories built on it. Commits when
   * it returns `ok: true`, rolls back otherwise. The callback must do no I/O beyond SQL,
   * since a deadlock (40P01) retries it once.
   */
  transaction<T extends Outcome>(fn: (repos: R) => Promise<T>): Promise<T>;
}

export interface UnitOfWorkHooks {
  /** A rollback that failed after another error; the original error is still thrown. */
  readonly onRollbackError?: (err: unknown) => void;
  readonly onDeadlockRetry?: (err: unknown) => void;
}

const DEADLOCK = '40P01';

/** COMMIT failed, so the outcome is unknown; wrapping it keeps a 40P01 here from being retried. */
export class CommitFailedError extends DatabaseFailureError {
  override readonly name = 'CommitFailedError';
  override readonly code = 'commit_failed';
  constructor(cause: unknown) {
    super('COMMIT failed; the transaction outcome is unknown', { cause });
  }
}

/** Tags a failure of the database itself; anything else (a bug, a lost lease) passes as is. */
function asDatabaseFailure(err: unknown): unknown {
  if (err instanceof DatabaseFailureError || !isDatabaseFailure(err)) return err;
  const detail = err instanceof Error ? err.message : String(err);
  return new DatabaseFailureError(`database failure: ${detail}`, { cause: err });
}

export function createUnitOfWork<R>(
  db: Kysely<Database>,
  createRepositories: (executor: Kysely<Database>) => R,
  hooks: UnitOfWorkHooks = {},
): UnitOfWork<R> {
  async function once<T extends Outcome>(fn: (repos: R) => Promise<T>): Promise<T> {
    // Set on every transaction, so a role or database default can't change it (D-037).
    const trx = await db.startTransaction().setIsolationLevel('read committed').execute();
    let result: T;
    try {
      result = await fn(createRepositories(trx));
    } catch (err) {
      await trx
        .rollback()
        .execute()
        .catch((rollbackErr: unknown) => hooks.onRollbackError?.(rollbackErr));
      throw err;
    }
    if (!result.ok) {
      await trx.rollback().execute();
      return result;
    }
    try {
      await trx.commit().execute();
    } catch (err) {
      // Kysely keeps the connection after most COMMIT errors; ROLLBACK is what releases it.
      await trx
        .rollback()
        .execute()
        .catch((rollbackErr: unknown) => hooks.onRollbackError?.(rollbackErr));
      // A failed COMMIT has an unknown outcome, so it is never retried here (SAD 9b).
      throw new CommitFailedError(err);
    }
    return result;
  }

  return {
    async transaction(fn) {
      try {
        try {
          return await once(fn);
        } catch (err) {
          // 40001 isn't retried: at READ COMMITTED it means a stricter level slipped in.
          if (sqlState(err) !== DEADLOCK) throw err;
          hooks.onDeadlockRetry?.(err);
          return await once(fn);
        }
      } catch (err) {
        throw asDatabaseFailure(err);
      }
    },
  };
}
