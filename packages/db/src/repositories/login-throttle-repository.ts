import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/** How hard local login is throttled per account (REQ-216); every length is in seconds. */
export interface LoginThrottlePolicy {
  readonly windowSeconds: number;
  /** Attempts allowed in one window, whatever their outcome. */
  readonly maxAttempts: number;
  /** Failures in one window that lock the account. */
  readonly maxFailures: number;
  readonly lockSeconds: number;
}

export type LoginAdmission =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: 'locked' | 'too_many_attempts';
      /** Whole seconds until an attempt could be allowed again, at least 1. */
      readonly retryAfterSeconds: number;
    };

export interface LoginThrottleRepository {
  /**
   * Counts one attempt on the account and says whether it may go ahead: not while locked, and
   * not past the window's attempt limit. The count and the check are one statement, so racing
   * attempts can't all slip under the limit.
   */
  admit(accountSha256: Buffer, policy: LoginThrottlePolicy): Promise<LoginAdmission>;
  /** Counts a failure; true when this one locked the account. */
  recordFailure(accountSha256: Buffer, policy: LoginThrottlePolicy): Promise<boolean>;
  /** A successful login forgives the window's failures. Attempts still count. */
  recordSuccess(accountSha256: Buffer): Promise<void>;
  /** Deletes up to `limit` rows whose window and lock both ended over `olderThanSeconds` ago. */
  sweep(olderThanSeconds: number, limit: number): Promise<number>;
}

const secs = (n: number) => sql`make_interval(secs => ${n})`;

/**
 * Accounts are people, not workspaces, so there is no workspace scope here (like sessions).
 * Every time is the database's, so api replicas with drifting clocks agree on a lock.
 */
export function createLoginThrottleRepository(db: Kysely<Database>): LoginThrottleRepository {
  return {
    async admit(account, p) {
      const expired = sql`t.window_started_at <= now() - ${secs(p.windowSeconds)}`;
      const res = await sql<{ attempts: number; lock_left: number | null; window_left: number }>`
        INSERT INTO login_throttle AS t (account_sha256, attempts)
        VALUES (${account}, 1)
        ON CONFLICT (account_sha256) DO UPDATE SET
          window_started_at = CASE WHEN ${expired} THEN now() ELSE t.window_started_at END,
          attempts = CASE WHEN ${expired} THEN 1 ELSE t.attempts + 1 END,
          failures = CASE WHEN ${expired} THEN 0 ELSE t.failures END,
          updated_at = now()
        RETURNING
          t.attempts,
          CASE WHEN t.locked_until > now()
            THEN ceil(extract(epoch FROM t.locked_until - now()))::int END AS lock_left,
          ceil(extract(epoch FROM t.window_started_at + ${secs(p.windowSeconds)} - now()))::int
            AS window_left`.execute(db);
      const row = res.rows[0];
      if (row === undefined) throw new Error('login_throttle upsert returned no row');
      if (row.lock_left !== null) {
        return { allowed: false, reason: 'locked', retryAfterSeconds: Math.max(1, row.lock_left) };
      }
      if (row.attempts > p.maxAttempts) {
        return {
          allowed: false,
          reason: 'too_many_attempts',
          retryAfterSeconds: Math.max(1, row.window_left),
        };
      }
      return { allowed: true };
    },

    async recordFailure(account, p) {
      // The row lock orders concurrent failures, so exactly one of them crosses the limit.
      const res = await sql<{ locked: boolean }>`
        WITH old AS (
          SELECT failures FROM login_throttle WHERE account_sha256 = ${account} FOR UPDATE
        )
        UPDATE login_throttle t SET
          failures = CASE WHEN old.failures + 1 >= ${p.maxFailures} THEN 0 ELSE old.failures + 1 END,
          locked_until = CASE WHEN old.failures + 1 >= ${p.maxFailures}
            THEN now() + ${secs(p.lockSeconds)} ELSE t.locked_until END,
          updated_at = now()
        FROM old
        WHERE t.account_sha256 = ${account}
        RETURNING old.failures + 1 >= ${p.maxFailures} AS locked`.execute(db);
      return res.rows[0]?.locked ?? false;
    },

    async recordSuccess(account) {
      await db
        .updateTable('login_throttle')
        .set({ failures: 0, updated_at: sql<Date>`now()` })
        .where('account_sha256', '=', account)
        .execute();
    },

    async sweep(olderThan, limit) {
      // SKIP LOCKED, so a sweep never waits on a login's row or another sweep. Run it in its own
      // transaction: its locks held across another write could still deadlock.
      const res = await sql`
        DELETE FROM login_throttle WHERE account_sha256 IN (
          SELECT account_sha256 FROM login_throttle
          WHERE updated_at < now() - ${secs(olderThan)}
            AND (locked_until IS NULL OR locked_until < now())
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )`.execute(db);
      return Number(res.numAffectedRows ?? 0n);
    },
  };
}
