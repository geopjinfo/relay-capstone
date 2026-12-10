import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { storedTotp, totpColumns, type StoredTotp } from './user-repository.js';

export interface TotpState {
  /** Null when TOTP is off. */
  readonly totp: StoredTotp | null;
  readonly lastStep: number;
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
  state(userId: string, opts?: { readonly lock?: boolean }): Promise<TotpState | null>;
  /** Starts a set-up, replacing any unfinished one, and says when it lapses. */
  begin(userId: string, totp: StoredTotp, ttlSeconds: number): Promise<Date>;
  pending(userId: string): Promise<PendingTotp | null>;
  /** Drops an unfinished set-up; true when there was one. */
  abandon(userId: string): Promise<boolean>;
  /**
   * Turns TOTP on with `totp`, recording `step` as used so the confirming code can't sign in
   * too. Only while TOTP is still off, so two confirms at once can't swap secrets.
   */
  enable(userId: string, totp: StoredTotp, step: number): Promise<boolean>;
  /** Turns TOTP off, only while the stored secret is still `expected`. */
  disable(userId: string, expected: StoredTotp): Promise<boolean>;
  /** Whether one of the user's orgs has another member, which makes TOTP required (D-V3-6). */
  inSharedOrg(userId: string): Promise<boolean>;
}

const secs = (n: number) => sql<Date>`now() + make_interval(secs => ${n}::integer)`;

export function createTotpRepository(db: Kysely<Database>): TotpRepository {
  return {
    async state(userId, opts) {
      let q = db
        .selectFrom('user_credentials')
        .select(['totp_secret', 'totp_sealed', 'totp_kek_id', 'totp_last_step'])
        .where('user_id', '=', userId);
      if (opts?.lock === true) q = q.forUpdate();
      const row = await q.executeTakeFirst();
      return row === undefined
        ? null
        : { totp: storedTotp(row), lastStep: Number(row.totp_last_step) };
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

    async abandon(userId) {
      const res = await db
        .deleteFrom('totp_enrolments')
        .where('user_id', '=', userId)
        .executeTakeFirst();
      return Number(res.numDeletedRows) === 1;
    },

    async enable(userId, totp, step) {
      const res = await db
        .updateTable('user_credentials')
        .set({ ...totpColumns(totp), totp_last_step: step, updated_at: sql<Date>`now()` })
        .where('user_id', '=', userId)
        .where('totp_secret', 'is', null)
        .where('totp_sealed', 'is', null)
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async disable(userId, expected) {
      let q = db
        .updateTable('user_credentials')
        .set({
          totp_secret: null,
          totp_sealed: null,
          totp_kek_id: null,
          updated_at: sql<Date>`now()`,
        })
        .where('user_id', '=', userId);
      q =
        expected.kind === 'raw'
          ? q.where('totp_secret', '=', expected.secret)
          : q.where('totp_sealed', '=', expected.sealed).where('totp_kek_id', '=', expected.kekId);
      const res = await q.executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async inSharedOrg(userId) {
      const { rows } = await sql<{ shared: boolean }>`
        SELECT relay_user_in_shared_org(${userId}) AS shared`.execute(db);
      return rows[0]?.shared === true;
    },
  };
}
