import type { Kysely } from 'kysely';
import { DatabaseFailureError } from '@relay/engine';
import { isDatabaseFailure, sqlState } from '../errors.js';
import type { Database } from '../schema/tables.js';
import {
  armHoldCap,
  backendOf,
  cancelHeldBackend,
  HoldCapExceededError,
  type HoldCap,
} from './hold-cap.js';
import { setWorkspace } from './workspace-session.js';

/** What a transaction callback returns: `ok: false` rolls back, like a thrown error. */
export interface Outcome {
  readonly ok: boolean;
}

export interface UnitOfWork<R> {
  /**
   * Runs `fn` in one READ COMMITTED transaction with repositories built on it. Commits when
   * it returns `ok: true`, rolls back otherwise. The callback must do no I/O beyond SQL,
   * since a deadlock (40P01) retries it once, after a short jittered pause.
   */
  transaction<T extends Outcome>(fn: (repos: R) => Promise<T>): Promise<T>;
}

export interface UnitOfWorkHooks {
  /** A rollback that failed after another error; the original error is still thrown. */
  readonly onRollbackError?: (err: unknown) => void;
  readonly onDeadlockRetry?: (err: unknown) => void;
  /**
   * The pause before the deadlock retry, in ms, clamped to 0 to 1,000 (a non-finite value means
   * 0); tests pin it. Defaults to `deadlockRetryDelayMs`.
   */
  readonly deadlockRetryDelayMs?: () => number;
  /** The hold cap's cancel query failed; the transaction still rolls back at the end. */
  readonly onHoldCapCancelError?: (err: unknown) => void;
}

export interface UnitOfWorkOptions extends UnitOfWorkHooks {
  /**
   * Sets `relay.workspace_id` at the start of every transaction (REQ-219), which the workspace
   * row-level security policies hold the api role to. The worker leaves it unset. A function is
   * read at the start of each transaction, so one unit of work can serve the request's own
   * workspace (REQ-712).
   */
  readonly workspaceId?: string | (() => string);
  /**
   * REQ-746: the longest a transaction may hold its pooled connection, in ms. Past it the
   * running statement is cancelled and the transaction rolls back with HoldCapExceededError,
   * whatever fn returns. Unset, nothing extra runs.
   */
  readonly holdCapMs?: number;
  /**
   * Where the cap's cancel runs; defaults to the same pool. A separate small pool keeps the
   * cancel from queueing behind the very transactions it is meant to cut.
   */
  readonly holdCapCancelDb?: Kysely<Database>;
}

const DEADLOCK = '40P01';
const RETRY_DELAY_MIN_MS = 10;
const RETRY_DELAY_MAX_MS = 50;
const RETRY_DELAY_CLAMP_MS = 1_000;

/**
 * 10 to 50 ms, uniform (D-202). The surviving transaction is still waiting on the victim's
 * transaction id, and Postgres doesn't hand it the freed row; a retry that starts at once can
 * take that row first and deadlock again. A short pause lets the survivor go first.
 */
export function deadlockRetryDelayMs(random: () => number = Math.random): number {
  return RETRY_DELAY_MIN_MS + random() * (RETRY_DELAY_MAX_MS - RETRY_DELAY_MIN_MS);
}

// setTimeout fires NaN, negative and over-2^31 delays after about 1 ms; clamp so a bad value
// can't silently turn the pause off or stall a transaction for days.
function pause(ms: number): Promise<void> {
  const bounded = Number.isFinite(ms) ? Math.min(Math.max(ms, 0), RETRY_DELAY_CLAMP_MS) : 0;
  return new Promise((resolve) => setTimeout(resolve, bounded));
}

/** COMMIT failed, so the outcome is unknown; wrapping it keeps a 40P01 here from being retried. */
export class CommitFailedError extends DatabaseFailureError {
  override readonly name = 'CommitFailedError';
  override readonly code = 'commit_failed';
  constructor(cause: unknown) {
    super('COMMIT failed; the transaction outcome is unknown', { cause });
  }
}

/** Tags a failure of the database itself; anything else (a bug, a lost lease) passes as is. */
export function asDatabaseFailure(err: unknown): unknown {
  if (err instanceof DatabaseFailureError || !isDatabaseFailure(err)) return err;
  const detail = err instanceof Error ? err.message : String(err);
  return new DatabaseFailureError(`database failure: ${detail}`, { cause: err });
}

export function createUnitOfWork<R>(
  db: Kysely<Database>,
  createRepositories: (executor: Kysely<Database>) => R,
  hooks: UnitOfWorkOptions = {},
): UnitOfWork<R> {
  async function once<T extends Outcome>(fn: (repos: R) => Promise<T>): Promise<T> {
    // Read first, so a caller with no workspace throws before it takes a connection.
    const workspaceId =
      typeof hooks.workspaceId === 'function' ? hooks.workspaceId() : hooks.workspaceId;
    // Set on every transaction, so a role or database default can't change it (D-037).
    const trx = await db.startTransaction().setIsolationLevel('read committed').execute();
    let result: T;
    let cap: HoldCap | null = null;
    try {
      const capMs = hooks.holdCapMs;
      if (capMs !== undefined) {
        const { pid, xactStart } = await backendOf(trx, workspaceId);
        cap = armHoldCap(
          capMs,
          () => cancelHeldBackend(hooks.holdCapCancelDb ?? db, pid, xactStart),
          hooks.onHoldCapCancelError,
        );
      } else if (workspaceId !== undefined) {
        await setWorkspace(trx, workspaceId);
      }
      try {
        result = await fn(createRepositories(trx));
      } finally {
        await cap?.disarm();
      }
      // Past the cap nothing commits, even when fn caught the cancel and returned ok.
      if (cap?.expired === true) throw new HoldCapExceededError(cap.ms);
    } catch (err) {
      await trx
        .rollback()
        .execute()
        .catch((rollbackErr: unknown) => hooks.onRollbackError?.(rollbackErr));
      if (cap?.expired === true && !(err instanceof HoldCapExceededError)) {
        throw new HoldCapExceededError(cap.ms, { cause: err });
      }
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
          // once() has rolled back and returned its connection, so nothing is held while we wait.
          await pause((hooks.deadlockRetryDelayMs ?? deadlockRetryDelayMs)());
          return await once(fn);
        }
      } catch (err) {
        throw asDatabaseFailure(err);
      }
    },
  };
}
