import { sql, type Kysely } from 'kysely';
import type { AccountTokenPurposeColumn, Database } from '../schema/tables.js';

export type AccountTokenPurpose = AccountTokenPurposeColumn;
export const ACCOUNT_TOKEN_PURPOSES: readonly AccountTokenPurpose[] = [
  'verify_email',
  'reset_password',
  'invite',
];

export interface NewAccountToken {
  /** `atk_` and a UUID. */
  readonly id: string;
  readonly purpose: AccountTokenPurpose;
  readonly tokenSha256: Buffer;
  readonly subject: string;
  readonly email: string;
  readonly ttlSeconds: number;
}

export interface IssuedAccountToken {
  readonly id: string;
  readonly expiresAt: Date;
  /** Older live tokens of the same purpose and subject that this one retired. */
  readonly retired: number;
}

export interface SpentAccountToken {
  readonly id: string;
  readonly purpose: AccountTokenPurpose;
  readonly subject: string;
  readonly email: string;
}

/** Why a token didn't spend, in the contract's words (`EMAIL_TOKEN_ERRORS`). A retired token counts as used. */
export type AccountTokenRefusal = 'token_invalid' | 'token_expired' | 'token_used';

export type SpendOutcome =
  | { readonly ok: true; readonly token: SpentAccountToken }
  | { readonly ok: false; readonly reason: AccountTokenRefusal };

const secs = (n: number) => sql`make_interval(secs => ${n}::integer)`;

/**
 * Verify, reset and invite tokens (REQ-721, REQ-723, REQ-732, D-2050). Tokens belong to a person
 * or an invite, not a workspace, so like sessions there is no workspace scope here. Every time is
 * the database's, so api replicas agree on expiry.
 */
export interface AccountTokenRepository {
  /**
   * Retires the subject's live tokens of this purpose and adds the new one, in one statement, so
   * only the newest link in someone's inbox works.
   */
  issue(token: NewAccountToken): Promise<IssuedAccountToken>;
  /**
   * Spends a live token of this purpose in one UPDATE, so of two requests at once only one gets
   * it. Otherwise says why: unknown or another purpose is invalid, spent or retired is used.
   */
  spend(tokenSha256: Buffer, purpose: AccountTokenPurpose): Promise<SpendOutcome>;
  /**
   * A live token of this purpose without spending it, for a link's preview page (REQ-732); null
   * for an unknown, spent, retired or expired one.
   */
  peek(
    tokenSha256: Buffer,
    purpose: AccountTokenPurpose,
  ): Promise<{ readonly subject: string; readonly email: string } | null>;
  /** Retires every live token of this purpose for the subject, such as when an invite is revoked. */
  retire(purpose: AccountTokenPurpose, subject: string): Promise<number>;
  /** Tokens of this purpose issued in the last `seconds` for the subject, or to the address. */
  issuedSince(
    purpose: AccountTokenPurpose,
    by: { readonly subject: string } | { readonly email: string },
    seconds: number,
  ): Promise<number>;
  /** Deletes up to `limit` tokens that expired over `graceSeconds` ago; returns how many went. */
  sweep(graceSeconds: number, limit: number): Promise<number>;
}

export function createAccountTokenRepository(db: Kysely<Database>): AccountTokenRepository {
  return {
    async issue(t) {
      const run = async (tx: Kysely<Database>) => {
        // Two issues for one subject at once would each miss the other's new row and leave two
        // live links; the lock makes the second wait, and its statement's fresh snapshot then
        // retires the first.
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`account_tokens:${t.purpose}:${t.subject}`}, 0))`.execute(
          tx,
        );
        // A data-modifying CTE runs on the same snapshot as the insert, so the retire never sees
        // the new row and can't retire it.
        const res = await sql<{ id: string; expires_at: Date; retired: number }>`
          WITH retired AS (
            UPDATE account_tokens SET used_at = now()
            WHERE purpose = ${t.purpose} AND subject = ${t.subject}
              AND used_at IS NULL AND expires_at > now()
            RETURNING 1
          )
          INSERT INTO account_tokens (id, purpose, token_sha256, subject, email, expires_at)
          VALUES (${t.id}, ${t.purpose}, ${t.tokenSha256}, ${t.subject}, ${t.email},
                  now() + ${secs(t.ttlSeconds)})
          RETURNING id, expires_at, (SELECT count(*) FROM retired)::int AS retired`.execute(tx);
        const row = res.rows[0];
        if (row === undefined) throw new Error('account_tokens insert returned no row');
        return { id: row.id, expiresAt: row.expires_at, retired: row.retired };
      };
      // Inside the caller's unit of work the lock lasts until it commits; alone, it needs its own.
      return db.isTransaction ? run(db) : db.transaction().execute(run);
    },

    async spend(tokenSha256, purpose) {
      const row = await db
        .updateTable('account_tokens')
        .set({ used_at: sql<Date>`now()` })
        .where('token_sha256', '=', tokenSha256)
        .where('purpose', '=', purpose)
        .where('used_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .returning(['id', 'purpose', 'subject', 'email'])
        .executeTakeFirst();
      if (row !== undefined) return { ok: true, token: row };
      // Only read after a miss, so the reason can't let a caller spend anything.
      const seen = await db
        .selectFrom('account_tokens')
        .select(['purpose', 'used_at', sql<boolean>`expires_at <= now()`.as('expired')])
        .where('token_sha256', '=', tokenSha256)
        .executeTakeFirst();
      if (seen === undefined || seen.purpose !== purpose)
        return { ok: false, reason: 'token_invalid' };
      return { ok: false, reason: seen.used_at !== null ? 'token_used' : 'token_expired' };
    },

    async peek(tokenSha256, purpose) {
      const row = await db
        .selectFrom('account_tokens')
        .select(['subject', 'email'])
        .where('token_sha256', '=', tokenSha256)
        .where('purpose', '=', purpose)
        .where('used_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      return row ?? null;
    },

    async retire(purpose, subject) {
      const res = await db
        .updateTable('account_tokens')
        .set({ used_at: sql<Date>`now()` })
        .where('purpose', '=', purpose)
        .where('subject', '=', subject)
        .where('used_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      return Number(res.numUpdatedRows);
    },

    async issuedSince(purpose, by, seconds) {
      let q = db
        .selectFrom('account_tokens')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('purpose', '=', purpose)
        .where('created_at', '>', sql<Date>`now() - ${secs(seconds)}`);
      q =
        'subject' in by
          ? q.where('subject', '=', by.subject)
          : q.where(sql<string>`lower(email)`, '=', sql<string>`lower(${by.email})`);
      const row = await q.executeTakeFirstOrThrow();
      return Number(row.n);
    },

    async sweep(graceSeconds, limit) {
      // SKIP LOCKED, so a sweep never waits on a spend or on another replica's sweep.
      const res = await sql`
        DELETE FROM account_tokens WHERE id IN (
          SELECT id FROM account_tokens
          WHERE expires_at < now() - ${secs(graceSeconds)}
          ORDER BY expires_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )`.execute(db);
      return Number(res.numAffectedRows ?? 0n);
    },
  };
}
