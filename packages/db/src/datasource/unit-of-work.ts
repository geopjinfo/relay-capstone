import type { Kysely } from 'kysely';
import { sqlState } from '../errors.js';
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
    // A failed COMMIT has an unknown outcome; it is never retried here (SAD 9b).
    if (result.ok) await trx.commit().execute();
    else await trx.rollback().execute();
    return result;
  }

  return {
    async transaction(fn) {
      try {
        return await once(fn);
      } catch (err) {
        // 40001 isn't retried: at READ COMMITTED it means a stricter level slipped in.
        if (sqlState(err) !== DEADLOCK) throw err;
        hooks.onDeadlockRetry?.(err);
        return once(fn);
      }
    },
  };
}
