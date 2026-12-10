import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceRoleColumn } from '../schema/tables.js';
import { lockWorkspaceMembers } from './workspace-membership-lock.js';

export type OrgRole = 'owner' | 'admin' | 'member';

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly disabledAt: Date | null;
}

/** A TOTP secret as stored: raw, or sealed under a KEK with its id (REQ-276). */
export type StoredTotp =
  | { readonly kind: 'raw'; readonly secret: Buffer }
  | { readonly kind: 'sealed'; readonly sealed: Buffer; readonly kekId: string };

/** What a local login checks: the user and their credentials, read together. */
export interface LoginCandidate extends UserRecord {
  readonly passwordHash: string;
  /** Null when the account has no TOTP: multi mode lets it be off (D-V3-6, D-2130). */
  readonly totp: StoredTotp | null;
  readonly totpLastStep: number;
  /** False until the person spends a verify or reset link (REQ-721). */
  readonly emailVerified: boolean;
}

/** A user who signs in only through the OIDC provider: no password or TOTP secret. */
export interface NewSsoUser {
  readonly id: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly orgId: string;
  readonly orgRole: OrgRole;
  /** The workspace and initial role. Null leaves access to invitation redemption. */
  readonly workspaceId: string;
  readonly workspaceRole: WorkspaceRoleColumn | null;
}

export interface NewLocalUser extends NewSsoUser {
  readonly workspaceRole: WorkspaceRoleColumn;
  readonly passwordHash: string;
  readonly totp: StoredTotp;
}

/** The stored secret, or null when TOTP is off; the table's CHECKs allow at most one form. */
export function storedTotp(row: {
  readonly totp_secret: Buffer | null;
  readonly totp_sealed: Buffer | null;
  readonly totp_kek_id: string | null;
}): StoredTotp | null {
  if (row.totp_sealed !== null && row.totp_kek_id !== null)
    return { kind: 'sealed', sealed: row.totp_sealed, kekId: row.totp_kek_id };
  return row.totp_secret === null ? null : { kind: 'raw', secret: row.totp_secret };
}

export const totpColumns = (
  t: StoredTotp,
): {
  totp_secret: Buffer | null;
  totp_sealed: Buffer | null;
  totp_kek_id: string | null;
} =>
  t.kind === 'raw'
    ? { totp_secret: t.secret, totp_sealed: null, totp_kek_id: null }
    : { totp_secret: null, totp_sealed: t.sealed, totp_kek_id: t.kekId };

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
  /** Whether the user's local credentials hold a TOTP secret, raw or sealed. */
  hasTotp(userId: string): Promise<boolean>;
  /** By email, case-insensitively, saying whether the user has local credentials. */
  findByEmail(email: string): Promise<(UserRecord & { readonly hasLocalLogin: boolean }) | null>;
  /** The user an OIDC account is linked to, or null (REQ-211). */
  findByIdentity(issuer: string, subject: string): Promise<UserRecord | null>;
  /**
   * Links an OIDC account to a user. False when the account is already linked, or the user
   * already has a link for this issuer; the caller re-reads to tell which.
   */
  /** `email` is the provider's verified email, shown on the account page (REQ-726). */
  linkIdentity(
    userId: string,
    issuer: string,
    subject: string,
    email?: string | null,
  ): Promise<boolean>;
  /** The operator's create (scripts/user-create): user, credentials and both memberships. */
  createLocal(user: NewLocalUser): Promise<CreateUserOutcome>;
  /** The operator's create for an OIDC user, optionally with a workspace membership. */
  createSsoOnly(user: NewSsoUser): Promise<CreateUserOutcome>;
  /** Every stored TOTP secret, for `secrets-rewrap`; only the owner may read them in bulk. */
  totpSecrets(): Promise<readonly { readonly userId: string; readonly totp: StoredTotp }[]>;
  /**
   * Replaces a TOTP secret's stored form, only while it is still `expected` (same form and
   * KEK), so a concurrent change isn't overwritten. The owner's login only: the api can't.
   */
  storeTotp(userId: string, expected: StoredTotp, next: StoredTotp): Promise<boolean>;
}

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
          'u.email_verified_at',
          'c.password_hash',
          'c.totp_secret',
          'c.totp_sealed',
          'c.totp_kek_id',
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
        totp: storedTotp(row),
        totpLastStep: Number(row.totp_last_step),
        emailVerified: row.email_verified_at !== null,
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
      return toUser(
        await db.selectFrom('users').select(USER_COLUMNS).where('id', '=', id).executeTakeFirst(),
      );
    },

    async hasTotp(userId) {
      const row = await db
        .selectFrom('user_credentials')
        .select('user_id')
        .where('user_id', '=', userId)
        .where((eb) =>
          eb.or([eb('totp_secret', 'is not', null), eb('totp_sealed', 'is not', null)]),
        )
        .executeTakeFirst();
      return row !== undefined;
    },

    async findByEmail(email) {
      const row = await db
        .selectFrom('users')
        .leftJoin('user_credentials as c', 'c.user_id', 'users.id')
        .select(USER_COLUMNS.map((col) => `users.${col}` as const))
        .select('c.user_id as credential_user')
        .where(sql<string>`lower(users.email)`, '=', email.toLowerCase())
        .executeTakeFirst();
      const user = toUser(row);
      return user === null
        ? null
        : { ...user, hasLocalLogin: typeof row?.credential_user === 'string' };
    },

    async findByIdentity(issuer, subject) {
      return toUser(
        await db
          .selectFrom('user_identities as i')
          .innerJoin('users', 'users.id', 'i.user_id')
          .select(USER_COLUMNS.map((c) => `users.${c}` as const))
          .where('i.issuer', '=', issuer)
          .where('i.subject', '=', subject)
          .executeTakeFirst(),
      );
    },

    async linkIdentity(userId, issuer, subject, email = null) {
      // Either unique key may be taken; neither aborts the transaction.
      const row = await db
        .insertInto('user_identities')
        .values({ user_id: userId, issuer, subject, email })
        .onConflict((oc) => oc.doNothing())
        .returning('user_id')
        .executeTakeFirst();
      return row !== undefined;
    },

    createLocal: (user) => provision(user, user),
    createSsoOnly: (user) => provision(user),

    async totpSecrets() {
      const rows = await db
        .selectFrom('user_credentials')
        .select(['user_id', 'totp_secret', 'totp_sealed', 'totp_kek_id'])
        .orderBy('user_id')
        .execute();
      return rows.flatMap((r) => {
        const totp = storedTotp(r);
        return totp === null ? [] : [{ userId: r.user_id, totp }];
      });
    },

    async storeTotp(userId, expected, next) {
      let q = db
        .updateTable('user_credentials')
        .set({ ...totpColumns(next), updated_at: sql<Date>`now()` })
        .where('user_id', '=', userId);
      q =
        expected.kind === 'raw'
          ? q.where('totp_secret', '=', expected.secret)
          : q.where('totp_sealed', '=', expected.sealed).where('totp_kek_id', '=', expected.kekId);
      const res = await q.executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },
  };

  async function provision(
    user: NewSsoUser,
    credentials?: Pick<NewLocalUser, 'passwordHash' | 'totp'>,
  ): Promise<CreateUserOutcome> {
    const create = async (executor: Kysely<Database>): Promise<CreateUserOutcome> => {
      if (user.workspaceRole !== null) await lockWorkspaceMembers(executor, user.workspaceId);
      const inserted = await executor
        .insertInto('users')
        .values({
          id: user.id,
          email: user.email,
          display_name: user.displayName,
          // An operator proved who this person is before making the account (RUNBOOK).
          email_verified_at: sql<Date>`now()`,
        })
        .onConflict((oc) => oc.expression(sql`lower(email)`).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted === undefined) return 'email_taken';
      if (credentials !== undefined) {
        await executor
          .insertInto('user_credentials')
          .values({
            user_id: user.id,
            password_hash: credentials.passwordHash,
            ...totpColumns(credentials.totp),
          })
          .execute();
      }
      await executor
        .insertInto('org_memberships')
        .values({ user_id: user.id, org_id: user.orgId, role: user.orgRole })
        .execute();
      if (user.workspaceRole !== null) {
        await executor
          .insertInto('workspace_memberships')
          .values({ workspace_id: user.workspaceId, user_id: user.id, role: user.workspaceRole })
          .execute();
      }
      return 'created';
    };
    return db.isTransaction ? create(db) : db.transaction().execute(create);
  }
}

const USER_COLUMNS = ['id', 'email', 'display_name', 'disabled_at'] as const;

function toUser(
  row:
    | { id: string; email: string; display_name: string | null; disabled_at: Date | null }
    | undefined,
): UserRecord | null {
  return row === undefined
    ? null
    : { id: row.id, email: row.email, displayName: row.display_name, disabledAt: row.disabled_at };
}
