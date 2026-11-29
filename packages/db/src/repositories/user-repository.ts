import { sql, type Kysely } from 'kysely';
import { sqlState } from '../errors.js';
import type { Database } from '../schema/tables.js';

export type OrgRole = 'owner' | 'admin' | 'member';

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly disabledAt: Date | null;
}

/** What a local login checks: the user and their credentials, read together. */
export interface LoginCandidate extends UserRecord {
  readonly passwordHash: string;
  readonly totpSecret: Buffer;
  readonly totpLastStep: number;
}

export interface NewLocalUser {
  readonly id: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly passwordHash: string;
  readonly totpSecret: Buffer;
  readonly orgId: string;
  readonly orgRole: OrgRole;
}

export type CreateUserOutcome = 'created' | 'email_taken';

export interface UserRepository {
  /** By email, case-insensitively; null when there is no such user or no local credentials. */
  findLoginCandidate(email: string): Promise<LoginCandidate | null>;
  /**
   * Records `step` as the user's last TOTP step if it is later than the one stored. False means
   * the code's step was already used (or an older one), so the code must be refused.
   */
  acceptTotpStep(userId: string, step: number): Promise<boolean>;
  get(id: string): Promise<UserRecord | null>;
  /** The operator's create (scripts/user-create): user, credentials and org membership. */
  createLocal(user: NewLocalUser): Promise<CreateUserOutcome>;
}

const UNIQUE_VIOLATION = '23505';

/**
 * Users are organization-level identities (D1), so this repository has no workspace scope.
 * Credentials are read only through `findLoginCandidate`; nothing else returns them.
 */
export function createUserRepository(db: Kysely<Database>): UserRepository {
  return {
    async findLoginCandidate(email) {
      const row = await db
        .selectFrom('users as u')
        .innerJoin('user_credentials as c', 'c.user_id', 'u.id')
        .select([
          'u.id',
          'u.email',
          'u.display_name',
          'u.disabled_at',
          'c.password_hash',
          'c.totp_secret',
          'c.totp_last_step',
        ])
        .where(sql<string>`lower(u.email)`, '=', email.toLowerCase())
        .executeTakeFirst();
      if (row === undefined) return null;
      return {
        id: row.id,
        email: row.email,
        displayName: row.display_name,
        disabledAt: row.disabled_at,
        passwordHash: row.password_hash,
        totpSecret: row.totp_secret,
        totpLastStep: Number(row.totp_last_step),
      };
    },

    async acceptTotpStep(userId, step) {
      const res = await db
        .updateTable('user_credentials')
        .set({ totp_last_step: step, updated_at: sql<Date>`now()` })
        .where('user_id', '=', userId)
        .where('totp_last_step', '<', String(step))
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async get(id) {
      const row = await db
        .selectFrom('users')
        .select(['id', 'email', 'display_name', 'disabled_at'])
        .where('id', '=', id)
        .executeTakeFirst();
      return row === undefined
        ? null
        : {
            id: row.id,
            email: row.email,
            displayName: row.display_name,
            disabledAt: row.disabled_at,
          };
    },

    async createLocal(user) {
      try {
        await db
          .insertInto('users')
          .values({ id: user.id, email: user.email, display_name: user.displayName })
          .execute();
      } catch (err) {
        // The transaction is aborted after this, so the caller must roll back.
        if (sqlState(err) === UNIQUE_VIOLATION) return 'email_taken';
        throw err;
      }
      await db
        .insertInto('user_credentials')
        .values({
          user_id: user.id,
          password_hash: user.passwordHash,
          totp_secret: user.totpSecret,
        })
        .execute();
      await db
        .insertInto('org_memberships')
        .values({ user_id: user.id, org_id: user.orgId, role: user.orgRole })
        .execute();
      return 'created';
    },
  };
}
