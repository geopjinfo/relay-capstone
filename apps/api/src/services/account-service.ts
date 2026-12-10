import { createHash } from 'node:crypto';
import type {
  AccountProfile,
  AccountRepository,
  AuditRepository,
  LoginThrottlePolicy,
  LoginThrottleRepository,
  SoleOwnedOrg,
  TotpRepository,
  UnitOfWork,
} from '@relay/db';
import { passwordContextWord, type PasswordHasher } from '../lib/password.js';
import { authSource, NO_TRAIL, type AuthTrail } from './auth-audit.js';
import { recordAudit } from './audit.js';
import { DEFAULT_LOGIN_THROTTLE } from './login-service.js';
import { fail, ok, type Result } from './result.js';

export interface AccountRepositories {
  readonly account: AccountRepository;
  readonly totp: Pick<TotpRepository, 'inSharedOrg'>;
  readonly throttle: LoginThrottleRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export type SignInProviderName = 'google' | 'github';

export interface AccountView {
  readonly id: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly emailVerified: boolean;
  readonly hasPassword: boolean;
  readonly totpEnabled: boolean;
  readonly totpRequired: boolean;
  readonly identities: readonly {
    readonly provider: SignInProviderName;
    readonly email: string;
    readonly linkedAt: Date;
  }[];
  readonly soleOwnerOf: readonly SoleOwnedOrg[];
  readonly createdAt: Date;
}

/** Who is asking: the session's user, and the session itself, which a password change keeps. */
export interface AccountCaller {
  readonly userId: string;
  readonly sessionId: string;
  /** When the session signed in; adding a first password needs a recent one. */
  readonly signedInAt: Date;
}

export interface AccountService {
  get(caller: AccountCaller): Promise<Result<AccountView>>;
  rename(
    caller: AccountCaller,
    displayName: string,
    trail?: AuthTrail,
  ): Promise<Result<AccountView>>;
  changePassword(
    caller: AccountCaller,
    change: { readonly currentPassword?: string | undefined; readonly newPassword: string },
    trail?: AuthTrail,
  ): Promise<Result<null>>;
  /**
   * `DELETE /account` (REQ-726, D-2138): the email typed again, and `proveCode` for the TOTP
   * code when TOTP is on; without TOTP, a sign-in within the last 10 minutes stands in for it.
   */
  deleteAccount(
    caller: AccountCaller,
    confirm: { readonly email: string; readonly code?: string | undefined },
    proveCode: (code: string) => Promise<Result<null>>,
    trail?: AuthTrail,
  ): Promise<Result<null>>;
}

/**
 * Only the two providers the console offers are shown; an operator's own OIDC issuer (REQ-211)
 * is the install's sign-in, not a link the person manages, so it stays off the page.
 */
const PROVIDER_BY_ISSUER: ReadonlyMap<string, SignInProviderName> = new Map([
  ['https://accounts.google.com', 'google'],
  ['https://github.com', 'github'],
]);

/** Issuers compare without a trailing slash, as the id token and the config may differ there. */
const sameIssuer = (issuer: string): string => issuer.replace(/\/+$/, '');

/** Adding a first password needs a sign-in this recent, so a stolen session can't add one. */
export const RECENT_SIGN_IN_SECONDS = 600;

const GONE = 'No active session';
const WRONG_PASSWORD = 'That password is wrong';
const THROTTLED = 'Too many wrong passwords. Try again later.';

/** Its own throttle key per user, so guesses here can't lock sign-in, nor sign-in lock this. */
const throttleKey = (userId: string): Buffer =>
  createHash('sha256').update(`password_change\n${userId}`, 'utf8').digest();

/**
 * The signed-in person's own account (REQ-726, D-2132): read it, rename themselves, change or add
 * a password. `totp_required` says TOTP can't be off for this account: in single mode every local
 * account signs in with it, and in multi mode a password account in an org it shares needs it
 * before its next team action (D-V3-6).
 */
export function createAccountService(deps: {
  readonly uow: UnitOfWork<AccountRepositories>;
  readonly hasher: PasswordHasher;
  readonly tenancy: 'single' | 'multi';
  /** The install's own OIDC issuer (REQ-211), which may be Google's: its sign-ins aren't links. */
  readonly installIssuer?: string;
  readonly throttlePolicy?: LoginThrottlePolicy;
  /** How fresh a session must be to add a first password (default 10 minutes). */
  readonly recentSignInSeconds?: number;
  readonly now?: () => number;
}): AccountService {
  const policy = deps.throttlePolicy ?? DEFAULT_LOGIN_THROTTLE;
  const recentMs = (deps.recentSignInSeconds ?? RECENT_SIGN_IN_SECONDS) * 1000;
  const now = deps.now ?? Date.now;
  const installIssuer = deps.installIssuer === undefined ? null : sameIssuer(deps.installIssuer);

  const view = async (repos: AccountRepositories, p: AccountProfile): Promise<AccountView> => {
    const hasPassword = p.passwordHash !== null;
    const totpRequired =
      hasPassword && (deps.tenancy === 'single' || (await repos.totp.inSharedOrg(p.id)));
    const identities = [];
    for (const i of await repos.account.identities(p.id)) {
      const provider = PROVIDER_BY_ISSUER.get(sameIssuer(i.issuer));
      if (provider !== undefined && sameIssuer(i.issuer) !== installIssuer) {
        identities.push({ provider, email: i.email ?? p.email, linkedAt: i.linkedAt });
      }
    }
    return {
      id: p.id,
      email: p.email,
      displayName: p.displayName,
      emailVerified: p.emailVerified,
      hasPassword,
      totpEnabled: p.totpEnabled,
      totpRequired,
      identities,
      soleOwnerOf: await repos.account.soleOwnerOf(p.id),
      createdAt: p.createdAt,
    };
  };

  const read = (userId: string): Promise<Result<AccountView>> =>
    deps.uow.transaction(async (repos) => {
      const profile = await repos.account.profile(userId);
      return profile === null ? fail('unauthorized', GONE) : ok(await view(repos, profile));
    });

  return {
    get: (caller) => read(caller.userId),

    async rename(caller, displayName, trail = NO_TRAIL) {
      const done = await deps.uow.transaction(async ({ account, audit }) => {
        if (!(await account.rename(caller.userId, displayName))) {
          return fail<null>('unauthorized', GONE);
        }
        await recordAudit(audit, authSource(trail, caller.userId), {
          area: 'auth',
          action: 'account_renamed',
          targetType: 'user',
          targetId: caller.userId,
          summary: {},
        });
        return ok(null);
      });
      return done.ok ? read(caller.userId) : done;
    },

    async deleteAccount(caller, confirm, proveCode, trail = NO_TRAIL) {
      if (deps.tenancy === 'single') {
        return fail('forbidden', 'An operator removes accounts on this install (relay users)');
      }
      const { profile } = await deps.uow.transaction(async ({ account }) => ({
        ok: true,
        profile: await account.profile(caller.userId),
      }));
      if (profile === null) return fail('unauthorized', GONE);
      if (confirm.email.trim().toLowerCase() !== profile.email.toLowerCase()) {
        return fail('invalid_request', "confirm_email: doesn't match the account's email");
      }
      if (profile.totpEnabled) {
        if (confirm.code === undefined) {
          return fail('invalid_request', 'code: required while TOTP is on');
        }
        const proven = await proveCode(confirm.code);
        if (!proven.ok) return proven;
      } else if (now() - caller.signedInAt.getTime() > recentMs) {
        return fail('forbidden', 'Sign in again, then delete the account within 10 minutes');
      }
      return deps.uow.transaction(async ({ account, audit }) => {
        const outcome = await account.deleteAccount(caller.userId);
        if (outcome === 'not_found') return fail<null>('unauthorized', GONE);
        if (outcome === 'busy') {
          return fail<null>(
            'database_busy',
            'Your orgs or workspaces changed meanwhile; try again',
          );
        }
        if (outcome === 'sole_owner') {
          return fail<null>(
            'sole_org_owner',
            'Make someone else an owner of each org and workspace you own alone, then delete the account',
          );
        }
        // The actor is kept as an id only: the row that named them is gone.
        await recordAudit(audit, authSource(trail, caller.userId), {
          area: 'auth',
          action: 'account_deleted',
          targetType: 'user',
          targetId: caller.userId,
          summary: {},
        });
        return ok(null);
      });
    },

    async changePassword(caller, change, trail = NO_TRAIL) {
      const { profile } = await deps.uow.transaction(async ({ account }) => ({
        ok: true,
        profile: await account.profile(caller.userId),
      }));
      if (profile === null) return fail('unauthorized', GONE);
      const expected = profile.passwordHash;
      // Single mode signs local accounts in with a password and TOTP the operator set up
      // together (REQ-276); a password alone there would make an account that can't sign in.
      if (expected === null && deps.tenancy === 'single') {
        return fail('forbidden', 'An operator adds passwords on this install (relay users)');
      }
      // With no current password to ask for, a fresh sign-in at the provider stands in for it.
      if (expected === null && now() - caller.signedInAt.getTime() > recentMs) {
        return fail('forbidden', 'Sign in again, then add the password within 10 minutes');
      }
      // The word itself isn't echoed: it may be part of the password.
      if (passwordContextWord(change.newPassword, profile.email) !== null) {
        return fail(
          'invalid_request',
          'new_password: must not contain the product name, "workflow", or part of the email address',
        );
      }
      if (expected !== null) {
        if (change.currentPassword === undefined) {
          return fail('invalid_request', 'current_password: required to change the password');
        }
        const { admission } = await deps.uow.transaction(async ({ throttle }) => ({
          ok: true,
          admission: await throttle.admit(throttleKey(caller.userId), policy),
        }));
        if (!admission.allowed) {
          return {
            ok: false,
            error: {
              code: 'rate_limited',
              message: THROTTLED,
              retryAfterSeconds: admission.retryAfterSeconds,
            },
          };
        }
        // Outside any transaction: argon2 takes tens of milliseconds (D-288).
        if (!(await deps.hasher.verify(expected, change.currentPassword))) {
          await deps.uow.transaction(async ({ throttle }) => {
            await throttle.recordFailure(throttleKey(caller.userId), policy);
            return { ok: true };
          });
          return fail('password_incorrect', WRONG_PASSWORD);
        }
      }
      const newHash = await deps.hasher.hash(change.newPassword);
      return deps.uow.transaction(async ({ account, throttle, audit }) => {
        // Fenced on the hash just checked: a change that raced this one wins, and this one asks
        // for the password again rather than overwrite it.
        if (!(await account.setPassword(caller.userId, expected, newHash))) {
          return fail<null>('revision_conflict', 'The password changed meanwhile; try again');
        }
        const ended = await account.endOtherSessions(caller.userId, caller.sessionId);
        if (expected !== null) await throttle.recordSuccess(throttleKey(caller.userId));
        await recordAudit(audit, authSource(trail, caller.userId), {
          area: 'auth',
          action: expected === null ? 'password_added' : 'password_changed',
          targetType: 'user',
          targetId: caller.userId,
          summary: { other_sessions_ended: ended },
        });
        return ok(null);
      });
    },
  };
}
