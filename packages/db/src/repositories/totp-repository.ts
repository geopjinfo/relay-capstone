import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { storedTotp, totpColumns, type StoredTotp } from './user-repository.js';

export interface TotpState {
  /** Null when TOTP is off. */
  readonly totp: StoredTotp | null;
  readonly lastStep: number;
  /** For the password check that guards starting a set-up. */
  readonly passwordHash: string;
}

export interface PendingTotp {
  readonly totp: StoredTotp;
  readonly expiresAt: Date;
  /** By the database's clock, so api replicas agree. */
  readonly expired: boolean;
}

/**
 * TOTP set up and turned off from the account page (REQ-725, D-2130). The secret waits in
 * totp_enrolments until a code proves the person's app has it; only then does it move into
 * user_credentials. Users are org-level, so like the user repository there is no workspace scope.
 */
export interface TotpRepository {
  /** The user's TOTP state, or null when they have no local credentials (no password). */
  state(userId: string): Promise<TotpState | null>;
  /** Starts a set-up, replacing any unfinished one, and says when it lapses. */
  begin(userId: string, totp: StoredTotp, ttlSeconds: number): Promise<Date>;
  pending(userId: string): Promise<PendingTotp | null>;
  /**
   * Drops an unfinished set-up; true when there was one. `lapsedOnly` leaves one that a
   * newer begin just replaced.
   */
  abandon(userId: string, opts?: { readonly lapsedOnly?: boolean }): Promise<boolean>;
  /** Deletes up to `limit` set-ups that lapsed over an hour ago, so no unused secret lingers. */
  sweep(limit: number): Promise<number>;
  /**
   * Turns TOTP on with `totp`, recording `step` as used so the confirming code can't sign in
   * too. Only while TOTP is still off, so two confirms at once can't swap secrets. Through an
   * owner's function: the api role can't write the secret columns (REQ-276).
   */
  enable(userId: string, totp: StoredTotp, step: number): Promise<boolean>;
  /**
   * Turns TOTP off, only while the stored secret is still `expected` and `step` is newer than
   * the last one used, which it then records. Through an owner's function, like `enable`.
   */
  disable(userId: string, expected: StoredTotp, step: number): Promise<boolean>;
  /** Whether someone else shares one of the user's orgs, which makes TOTP required (D-V3-6). */
  inSharedOrg(userId: string): Promise<boolean>;
  /**
   * A local account with no TOTP that shares an org: it must set TOTP up before acting in a
   * workspace (D-V3-6). False for an account with no password, which its provider covers.
   */
  mustEnrol(userId: string): Promise<boolean>;
}

const secs = (n: number) => sql<Date>`now() + make_interval(secs => ${n}::integer)`;

export function createTotpRepository(db: Kysely<Database>): TotpRepository {
  return {
    async state(userId) {
      const row = await db
        .selectFrom('user_credentials')
        .select(['password_hash', 'totp_secret', 'totp_sealed', 'totp_kek_id', 'totp_last_step'])
        .where('user_id', '=', userId)
        .executeTakeFirst();
      return row === undefined
        ? null
        : {
            totp: storedTotp(row),
            lastStep: Number(row.totp_last_step),
            passwordHash: row.password_hash,
          };
    },

    async begin(userId, totp, ttlSeconds) {
      const row = await db
        .insertInto('totp_enrolments')
        .values({ user_id: userId, ...totpColumns(totp), expires_at: secs(ttlSeconds) })
        .onConflict((oc) =>
          oc.column('user_id').doUpdateSet({
            ...totpColumns(totp),
            expires_at: secs(ttlSeconds),
          }),
        )
        .returning('expires_at')
        .executeTakeFirstOrThrow();
      return row.expires_at;
    },

    async pending(userId) {
      const row = await db
        .selectFrom('totp_enrolments')
        .select([
          'totp_secret',
          'totp_sealed',
          'totp_kek_id',
          'expires_at',
          sql<boolean>`expires_at <= now()`.as('expired'),
        ])
        .where('user_id', '=', userId)
        .executeTakeFirst();
      if (row === undefined) return null;
      const totp = storedTotp(row);
      // The table's CHECKs require exactly one form, so a row always has a secret.
      if (totp === null) throw new Error('totp_enrolments row has no secret');
      return { totp, expiresAt: row.expires_at, expired: row.expired };
    },

    async abandon(userId, opts) {
      let q = db.deleteFrom('totp_enrolments').where('user_id', '=', userId);
      if (opts?.lapsedOnly === true) q = q.where(sql<boolean>`expires_at <= now()`);
      const res = await q.executeTakeFirst();
      return Number(res.numDeletedRows) === 1;
    },

    async sweep(limit) {
      const res = await db
        .deleteFrom('totp_enrolments')
        .where(
          'user_id',
          'in',
          db
            .selectFrom('totp_enrolments')
            .select('user_id')
            .where(sql<boolean>`expires_at < now() - interval '1 hour'`)
            .limit(limit)
            .forUpdate()
            .skipLocked(),
        )
        .executeTakeFirst();
      return Number(res.numDeletedRows);
    },

    async enable(userId, totp, step) {
      const c = totpColumns(totp);
      const { rows } = await sql<{ done: boolean }>`
        SELECT relay_totp_enable(${userId}, ${c.totp_secret}, ${c.totp_sealed}, ${c.totp_kek_id},
          ${step}) AS done`.execute(db);
      return rows[0]?.done === true;
    },

    async disable(userId, expected, step) {
      const c = totpColumns(expected);
      const { rows } = await sql<{ done: boolean }>`
        SELECT relay_totp_disable(${userId}, ${c.totp_secret}, ${c.totp_sealed}, ${c.totp_kek_id},
          ${step}) AS done`.execute(db);
      return rows[0]?.done === true;
    },

    async inSharedOrg(userId) {
      const { rows } = await sql<{ shared: boolean }>`
        SELECT relay_user_in_shared_org(${userId}) AS shared`.execute(db);
      return rows[0]?.shared === true;
    },

    async mustEnrol(userId) {
      const { rows } = await sql<{ must: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM user_credentials
           WHERE user_id = ${userId} AND totp_secret IS NULL AND totp_sealed IS NULL
        ) AND relay_user_in_shared_org(${userId}) AS must`.execute(db);
      return rows[0]?.must === true;
    },
  };
}
