import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

export interface AccountProfile {
  readonly id: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly emailVerified: boolean;
  readonly createdAt: Date;
  /** Null when the account has no password (it signs in through a provider). */
  readonly passwordHash: string | null;
  readonly totpEnabled: boolean;
}

export interface AccountIdentity {
  readonly issuer: string;
  readonly email: string | null;
  readonly linkedAt: Date;
}

export interface SoleOwnedOrg {
  readonly orgId: string;
  readonly name: string;
}

/**
 * The signed-in person's own account (REQ-726, D-2132). Users are org-level identities, so there
 * is no workspace scope. The password hash is read here only for the current-password check;
 * it is never returned past the service.
 */
export interface AccountRepository {
  profile(userId: string): Promise<AccountProfile | null>;
  identities(userId: string): Promise<readonly AccountIdentity[]>;
  /** Orgs the user is the only owner of, across every org (an owner's function). */
  soleOwnerOf(userId: string): Promise<readonly SoleOwnedOrg[]>;
  rename(userId: string, displayName: string): Promise<boolean>;
  /**
   * Sets the password through an owner's function, only while the stored hash is still
   * `expectedHash`, or, when that is null, while the account has none.
   */
  setPassword(userId: string, expectedHash: string | null, newHash: string): Promise<boolean>;
  /** Ends every session of the user but `keepSessionId`; how many ended. */
  endOtherSessions(userId: string, keepSessionId: string): Promise<number>;
  /**
   * Removes the user's link at `issuer` through an owner's function, unless it is their last way
   * to sign in (no password and no other link): then `last_method`, and nothing changes.
   */
  unlinkIdentity(userId: string, issuer: string): Promise<UnlinkOutcome>;
  /** Marks the email verified, keeping the first time it was; false for an unknown user. */
  markEmailVerified(userId: string): Promise<boolean>;
  /**
   * Deletes the user through an owner's function, unless they are the only owner of an org or a
   * workspace: then `sole_owner`, and nothing changes. `busy` when they became an owner of
   * another org while it ran; retrying is safe. Keys they made are revoked, not deleted.
   */
  deleteAccount(userId: string): Promise<DeleteAccountOutcome>;
  /**
   * Creates an unverified account with a password and, when `org` is given, a personal org with
   * a default workspace it owns, all through an owner's function; nothing is written unless all
   * of it is (REQ-720).
   */
  signUp(account: NewSignUp): Promise<SignUpOutcome>;
  /**
   * Creates an account with no password, its email verified, linked to the provider account
   * that vouched for it, and the personal org as `signUp` does (REQ-720, REQ-722).
   */
  signUpWithProvider(account: NewProviderSignUp): Promise<ProviderSignUpOutcome>;
  /** Ends every session of the user, such as after a password reset; how many ended. */
  endAllSessions(userId: string): Promise<number>;
}

export interface NewSignUp {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly passwordHash: string;
  readonly org: {
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly workspaceId: string;
  } | null;
}

export interface NewProviderSignUp extends Omit<NewSignUp, 'passwordHash'> {
  readonly issuer: string;
  readonly subject: string;
}

export type ProviderSignUpOutcome = SignUpOutcome | 'identity_taken';
const PROVIDER_SIGN_UP_OUTCOMES: readonly string[] = [
  'created',
  'email_taken',
  'slug_taken',
  'identity_taken',
];
const isProviderSignUpOutcome = (v: unknown): v is ProviderSignUpOutcome =>
  typeof v === 'string' && PROVIDER_SIGN_UP_OUTCOMES.includes(v);

export type SignUpOutcome = 'created' | 'email_taken' | 'slug_taken';
const SIGN_UP_OUTCOMES: readonly string[] = ['created', 'email_taken', 'slug_taken'];
const isSignUpOutcome = (v: unknown): v is SignUpOutcome =>
  typeof v === 'string' && SIGN_UP_OUTCOMES.includes(v);

export type DeleteAccountOutcome = 'deleted' | 'not_found' | 'sole_owner' | 'busy';
const DELETE_OUTCOMES: readonly string[] = ['deleted', 'not_found', 'sole_owner', 'busy'];
const isDeleteOutcome = (v: unknown): v is DeleteAccountOutcome =>
  typeof v === 'string' && DELETE_OUTCOMES.includes(v);

export type UnlinkOutcome = 'unlinked' | 'not_linked' | 'last_method';
const UNLINK_OUTCOMES: readonly string[] = ['unlinked', 'not_linked', 'last_method'];
const isUnlinkOutcome = (v: unknown): v is UnlinkOutcome =>
  typeof v === 'string' && UNLINK_OUTCOMES.includes(v);

export function createAccountRepository(db: Kysely<Database>): AccountRepository {
  return {
    async profile(userId) {
      const row = await db
        .selectFrom('users as u')
        .leftJoin('user_credentials as c', 'c.user_id', 'u.id')
        .select([
          'u.id',
          'u.email',
          'u.display_name',
          'u.created_at',
          'u.email_verified_at',
          'c.password_hash',
          sql<boolean>`(c.totp_secret IS NOT NULL OR c.totp_sealed IS NOT NULL)`.as('totp'),
        ])
        .where('u.id', '=', userId)
        .where('u.disabled_at', 'is', null)
        .executeTakeFirst();
      if (row === undefined) return null;
      return {
        id: row.id,
        email: row.email,
        displayName: row.display_name,
        emailVerified: row.email_verified_at !== null,
        createdAt: row.created_at,
        passwordHash: row.password_hash,
        totpEnabled: row.totp,
      };
    },

    async identities(userId) {
      const rows = await db
        .selectFrom('user_identities')
        .select(['issuer', 'email', 'created_at'])
        .where('user_id', '=', userId)
        .orderBy('created_at')
        .orderBy('issuer')
        .execute();
      return rows.map((r) => ({ issuer: r.issuer, email: r.email, linkedAt: r.created_at }));
    },

    async soleOwnerOf(userId) {
      const { rows } = await sql<{ org_id: string; name: string }>`
        SELECT org_id, name FROM relay_user_sole_owner_orgs(${userId})`.execute(db);
      return rows.map((r) => ({ orgId: r.org_id, name: r.name }));
    },

    async rename(userId, displayName) {
      const res = await db
        .updateTable('users')
        .set({ display_name: displayName })
        .where('id', '=', userId)
        .where('disabled_at', 'is', null)
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async setPassword(userId, expectedHash, newHash) {
      const { rows } = await sql<{ done: boolean }>`
        SELECT relay_set_password(${userId}, ${expectedHash}, ${newHash}) AS done`.execute(db);
      return rows[0]?.done === true;
    },

    async endOtherSessions(userId, keepSessionId) {
      const res = await db
        .deleteFrom('sessions')
        .where('user_id', '=', userId)
        .where('id', '<>', keepSessionId)
        .executeTakeFirst();
      return Number(res.numDeletedRows);
    },

    async markEmailVerified(userId) {
      const res = await db
        .updateTable('users')
        .set({ email_verified_at: sql<Date>`coalesce(email_verified_at, now())` })
        .where('id', '=', userId)
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async endAllSessions(userId) {
      const res = await db.deleteFrom('sessions').where('user_id', '=', userId).executeTakeFirst();
      return Number(res.numDeletedRows);
    },

    async signUp(a) {
      const { rows } = await sql<{ outcome: unknown }>`
        SELECT relay_sign_up(${a.userId}, ${a.email}, ${a.displayName}, ${a.passwordHash},
          ${a.org?.id ?? null}, ${a.org?.name ?? null}, ${a.org?.slug ?? null},
          ${a.org?.workspaceId ?? null}) AS outcome`.execute(db);
      const outcome = rows[0]?.outcome;
      if (!isSignUpOutcome(outcome)) throw new Error('relay_sign_up answered unexpectedly');
      return outcome;
    },

    async signUpWithProvider(a) {
      const { rows } = await sql<{ outcome: unknown }>`
        SELECT relay_sign_up_with_provider(${a.userId}, ${a.email}, ${a.displayName},
          ${a.issuer}, ${a.subject}, ${a.org?.id ?? null}, ${a.org?.name ?? null},
          ${a.org?.slug ?? null}, ${a.org?.workspaceId ?? null}) AS outcome`.execute(db);
      const outcome = rows[0]?.outcome;
      if (!isProviderSignUpOutcome(outcome)) {
        throw new Error('relay_sign_up_with_provider answered unexpectedly');
      }
      return outcome;
    },

    async deleteAccount(userId) {
      const { rows } = await sql<{ outcome: unknown }>`
        SELECT relay_delete_account(${userId}) AS outcome`.execute(db);
      const outcome = rows[0]?.outcome;
      if (!isDeleteOutcome(outcome)) throw new Error('relay_delete_account answered unexpectedly');
      return outcome;
    },

    async unlinkIdentity(userId, issuer) {
      const { rows } = await sql<{ outcome: unknown }>`
        SELECT relay_unlink_identity(${userId}, ${issuer}) AS outcome`.execute(db);
      const outcome = rows[0]?.outcome;
      if (!isUnlinkOutcome(outcome)) throw new Error('relay_unlink_identity answered unexpectedly');
      return outcome;
    },
  };
}
