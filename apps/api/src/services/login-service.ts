import { createHash, randomUUID } from 'node:crypto';
import { newToken } from '../lib/tokens.js';
import type {
  AuditRepository,
  LoginThrottlePolicy,
  LoginThrottleRepository,
  SessionMethod,
  SessionRepository,
  UnitOfWork,
  UserRepository,
} from '@relay/db';
import { RUNTIME_SETTINGS } from '@relay/contract';
import type { PasswordHasher } from '../lib/password.js';
import { hashSessionToken, mintSessionToken } from '../lib/session-token.js';
import { verifyTotp } from '../lib/totp.js';
import { createTotpVault, type TotpVault } from '../lib/totp-vault.js';
import type { SecurityEvent } from '../observability/security-events.js';
import {
  authSource,
  createAuthSampler,
  createRefusalWriter,
  DEFAULT_AUTH_SAMPLER,
  NO_TRAIL,
  recordSignIn,
  type AuthSampler,
  type InFlight,
  type AuthTrail,
} from './auth-audit.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result, type ServiceFailure } from './result.js';

export interface LoginRepositories {
  readonly users: UserRepository;
  readonly sessions: SessionRepository;
  readonly throttle: LoginThrottleRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/** REQ-216's defaults: 10 attempts or 5 failures per account in 15 minutes, then 15 locked. */
export const DEFAULT_LOGIN_THROTTLE: LoginThrottlePolicy = {
  windowSeconds: 15 * 60,
  maxAttempts: 10,
  maxFailures: 5,
  lockSeconds: 15 * 60,
};

/** What the controller logs about a refused login; never sent to the client. */
export interface LoginSecurityNote {
  readonly event: Extract<SecurityEvent, 'login_failed' | 'login_locked' | 'login_throttled'>;
  readonly reason: string;
  readonly userId?: string;
}

export type LoginOutcome =
  | { readonly ok: true; readonly value: SignedIn; readonly accountRef: string }
  | {
      readonly ok: false;
      readonly error: ServiceFailure;
      /** Set on a 429, for Retry-After. */
      readonly retryAfterSeconds?: number;
      readonly accountRef: string;
      readonly notes: readonly LoginSecurityNote[];
    };

export interface SessionLifetimes {
  readonly idleSeconds: number;
  readonly absoluteSeconds: number;
}

/**
 * ASVS 5.0 L2's ceilings (V7.3): 30 minutes idle, 12 hours absolute. The config can shorten
 * or lengthen them (RELAY_SESSION_IDLE_MINUTES, RELAY_SESSION_ABSOLUTE_HOURS).
 */
export const DEFAULT_SESSION_LIFETIMES: SessionLifetimes = {
  idleSeconds: RUNTIME_SETTINGS.session_idle_minutes.default * 60,
  absoluteSeconds: RUNTIME_SETTINGS.session_absolute_hours.default * 3_600,
};

export interface SessionDetails {
  readonly id: string;
  readonly user: {
    readonly id: string;
    readonly email: string;
    readonly displayName: string | null;
  };
  readonly method: SessionMethod;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly idleSeconds: number;
}

export interface SignedIn {
  /** The cookie's token: set once on the response, never stored or logged. */
  readonly token: string;
  readonly sessionId: string;
  readonly session: SessionDetails;
}

export interface LoginAttempt {
  readonly email: string;
  readonly password: string;
  /** The TOTP code; the demo account and, in multi mode, an account without TOTP leave it out. */
  readonly code?: string | undefined;
  readonly userAgent: string | null;
  /** The caller's address bucket, which the demo account's failures are counted by (REQ-652). */
  readonly address?: string;
  /** The request's ids for its audit row (REQ-215); none in tests that don't look. */
  readonly trail?: AuthTrail;
}

export interface LoginService {
  login(attempt: LoginAttempt): Promise<LoginOutcome>;
  /** The session a token names, if it is still active. */
  current(token: string): Promise<Result<SessionDetails>>;
  /**
   * Deletes the session row; an unknown token is not an error, so logout is idempotent. The
   * ended session's ids, or null when there was none.
   */
  logout(
    token: string,
    trail?: AuthTrail,
    /** Set when a new sign-in in the same browser ended it (REQ-276); goes in the row's summary. */
    reason?: 'replaced_on_sign_in',
  ): Promise<Result<{ readonly sessionId: string; readonly userId: string } | null>>;
}

/** The session's view, shared by every way of signing in. */
export function sessionDetails(
  user: SessionDetails['user'],
  s: { id: string; method: SessionMethod; createdAt: Date; expiresAt: Date },
  lifetimes: SessionLifetimes,
): SessionDetails {
  return {
    id: s.id,
    user,
    method: s.method,
    createdAt: s.createdAt,
    expiresAt: new Date(
      Math.min(s.expiresAt.getTime(), s.createdAt.getTime() + lifetimes.absoluteSeconds * 1_000),
    ),
    idleSeconds: lifetimes.idleSeconds,
  };
}

const MAX_USER_AGENT = 256;

/**
 * Creates a session for a user who has just proved who they are, inside the caller's
 * transaction. The token is returned once, for the cookie; only its hash is stored.
 */
export async function openSession(
  sessions: Pick<SessionRepository, 'create'>,
  user: SessionDetails['user'],
  method: SessionMethod,
  opts: {
    lifetimes: SessionLifetimes;
    nowMs: number;
    userAgent: string | null;
    verifiedEmail?: string;
  },
): Promise<SignedIn> {
  const minted = mintSessionToken();
  const created = await sessions.create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId: user.id,
    method,
    expiresAt: new Date(opts.nowMs + opts.lifetimes.absoluteSeconds * 1_000),
    userAgent: opts.userAgent?.slice(0, MAX_USER_AGENT) ?? null,
    ...(opts.verifiedEmail === undefined ? {} : { verifiedEmail: opts.verifiedEmail }),
  });
  const view = { id: user.id, email: user.email, displayName: user.displayName };
  return {
    token: minted.token,
    sessionId: created.id,
    session: sessionDetails(view, created, opts.lifetimes),
  };
}

// One message for every failure, so a caller can't tell a wrong email from a wrong password,
// a wrong code, a reused code or a disabled user (REQ-211).
const WRONG = 'Email, password or code is wrong';
const THROTTLED = 'Too many sign-in attempts. Try again later.';
/** What every refusal of an address its org signs in through SSO says (REQ-736). */
export const SSO_REQUIRED =
  'Your organization signs you in through its own provider. Use Sign in with SSO.';
// Stale throttle rows deleted per login; enough to keep up with any rate one api can serve.
const SWEEP_BATCH = 50;

/** The throttle's key: the SHA-256 of the email as the user lookup matches it, lowercased. */
export function accountKey(email: string): Buffer {
  return createHash('sha256').update(email.toLowerCase(), 'utf8').digest();
}

/**
 * Local login (REQ-211, D-288). The password check runs outside any transaction, since argon2
 * takes tens of milliseconds and must not hold a pooled connection. The TOTP step is recorded
 * and the session created in one transaction, so a code that loses a race against itself
 * creates no session. A missing user still costs one argon2 verify, against a hash made at
 * start-up, so timing doesn't reveal which emails exist.
 */
export function createLoginService(deps: {
  readonly uow: UnitOfWork<LoginRepositories>;
  readonly hasher: PasswordHasher;
  readonly lifetimes: SessionLifetimes;
  readonly lifetimesFor?: () => Promise<SessionLifetimes>;
  readonly throttlePolicy: LoginThrottlePolicy;
  /** For tests; Date.now otherwise. */
  readonly now?: () => number;
  /** Caps the rows anonymous refusals write; DEFAULT_AUTH_SAMPLER otherwise. */
  readonly sampler?: AuthSampler;
  /** Shared with shutdown, which waits for these rows (D-303). */
  readonly inFlight?: InFlight;
  /** Where a refusal row that couldn't be written is reported. */
  readonly log?: { warn(obj: object, msg: string): void; error?(obj: object, msg: string): void };
  /** Opens sealed TOTP secrets (REQ-276); raw ones only when absent. */
  readonly totp?: TotpVault;
  /**
   * The hosted trial's shared demo account (REQ-652): `email` lowercased, and whether the user
   * may still sign in on a password alone, asked after the password checks out.
   */
  readonly demoAccount?: {
    readonly email: string;
    mayUsePasswordOnly(userId: string): Promise<boolean>;
  };
  /**
   * Multi mode (D-V3-6, D-2130): an account with no TOTP signs in on its password alone. Off,
   * such an account is refused, since single mode requires TOTP for every local login.
   */
  readonly totpOptional?: boolean;
  /**
   * Multi mode (REQ-721, D-2200): an account that hasn't spent its verify link yet doesn't sign
   * in; with the right password it is told to check its inbox, and no failure is counted.
   */
  readonly requireVerifiedEmail?: boolean;
  /**
   * Whether an org enforces its own provider for this email's domain (REQ-736 part three). The
   * domain's enforcement is public through /auth/sso/start, so asking first reveals no account.
   */
  readonly ssoRequired?: (email: string) => Promise<boolean>;
  /**
   * Whether this user is a break-glass owner of the org enforcing SSO on `email` (D-2402): they
   * still sign in with password and code. Absent, enforcement refuses every password.
   */
  readonly breakGlass?: (userId: string, email: string) => Promise<boolean>;
}): LoginService {
  const vault = deps.totp ?? createTotpVault(null);
  const lifetimesFor = deps.lifetimesFor ?? (() => Promise.resolve(deps.lifetimes));
  const now = deps.now ?? Date.now;
  const audited = createRefusalWriter({
    uow: deps.uow,
    sampler: deps.sampler ?? createAuthSampler(DEFAULT_AUTH_SAMPLER),
    inFlight: deps.inFlight,
    log: deps.log,
  });
  // Made at creation, so even the first unknown email costs one verify and no hash.
  const dummy = deps.hasher.hash(newToken());
  dummy.catch(() => undefined);
  const dummyHash = (): Promise<string> => dummy;

  return {
    async login(attempt) {
      const demoAccount =
        deps.demoAccount !== undefined &&
        attempt.email.trim().toLowerCase() === deps.demoAccount.email
          ? deps.demoAccount
          : undefined;
      const accountRef = accountKey(attempt.email).toString('hex').slice(0, 16);
      // Everyone shares the demo account, so its failures are counted per caller too: a stranger
      // guessing locks out only themselves (REQ-652). Without an address it keeps one count.
      const account =
        demoAccount !== undefined && attempt.address !== undefined
          ? accountKey(`${attempt.email}\n${attempt.address}`)
          : accountKey(attempt.email);
      const trail = attempt.trail ?? NO_TRAIL;
      const policy = deps.throttlePolicy;
      // Counted before anything is read or verified, so a locked account costs one upsert and
      // an unknown email is counted exactly like a real one (REQ-216).
      const { admission } = await deps.uow.transaction(async ({ throttle }) => ({
        ok: true,
        admission: await throttle.admit(account, policy),
      }));
      // Its own transaction, after the admit commits: holding the sweep's row locks while
      // upserting could deadlock two logins whose sweeps each took the other's stale row.
      await deps.uow.transaction(async ({ throttle }) => {
        await throttle.sweep(Math.max(policy.windowSeconds, policy.lockSeconds), SWEEP_BATCH);
        return { ok: true };
      });
      if (!admission.allowed) {
        audited(
          trail,
          { outcome: 'denied', method: 'local', reason: admission.reason, accountRef },
          'login_throttled',
        );
        return {
          ok: false,
          error: { code: 'rate_limited', message: THROTTLED },
          retryAfterSeconds: admission.retryAfterSeconds,
          accountRef,
          notes: [{ event: 'login_throttled', reason: admission.reason }],
        };
      }
      const ssoRequired = (userId?: string): LoginOutcome => {
        const who = userId === undefined ? {} : { userId };
        // Sampled as an unknown email when no account is named yet: the answer is the domain's.
        audited(
          trail,
          { outcome: 'denied', method: 'local', reason: 'sso_required', accountRef, ...who },
          userId === undefined ? 'unknown_email' : undefined,
        );
        return {
          ok: false,
          error: { code: 'sso_required', message: SSO_REQUIRED },
          accountRef,
          notes: [{ event: 'login_failed', reason: 'sso_required', ...who }],
        };
      };
      // Lowercased here as the account lookup does, so a database collation can't read the
      // domain differently from the lookup.
      // Under enforcement only a break-glass owner gets past, and only with password and code.
      // Every other attempt reads sso_required, after the same password check, so neither the
      // answer nor its timing says who is a break-glass owner.
      let enforcedEmail: string | null = null;
      const typed = attempt.email.trim().toLowerCase();
      if (deps.ssoRequired !== undefined && (await deps.ssoRequired(typed))) {
        if (deps.breakGlass === undefined) return ssoRequired();
        enforcedEmail = typed;
      }
      const refuse = async (
        reason: string,
        userId?: string,
        answer: 'unauthorized' | 'sso_required' = 'unauthorized',
      ): Promise<LoginOutcome> => {
        const locked = await deps.uow.transaction(async ({ throttle }) => ({
          ok: true,
          locked: await throttle.recordFailure(account, policy),
        }));
        const who = userId === undefined ? {} : { userId };
        // An unknown email names no account, so a spray of them is sampled; a known account's
        // failures are already capped by its lockout.
        audited(
          trail,
          {
            outcome: 'failure',
            method: 'local',
            reason,
            accountRef,
            locked: locked.locked,
            ...who,
          },
          userId === undefined ? 'unknown_email' : undefined,
        );
        const notes: LoginSecurityNote[] = [{ event: 'login_failed', reason, ...who }];
        if (locked.locked) notes.push({ event: 'login_locked', reason: 'max_failures', ...who });
        // Under enforcement only a session differs: a wrong code reads like a wrong password,
        // so the answer never confirms a break-glass owner's password without the code.
        const error =
          answer === 'sso_required' || enforcedEmail !== null
            ? { code: 'sso_required' as const, message: SSO_REQUIRED }
            : { code: 'unauthorized' as const, message: WRONG };
        return { ok: false, error, accountRef, notes };
      };

      const read = await deps.uow.transaction(async ({ users }) => ({
        ok: true,
        candidate: await users.findLoginCandidate(attempt.email),
      }));
      const candidate = read.candidate;
      // The stored address is the one that counts; it can differ from what was typed only by
      // case or Unicode folding, so this asks again only then.
      if (
        candidate !== null &&
        enforcedEmail === null &&
        deps.ssoRequired !== undefined &&
        candidate.email.toLowerCase() !== typed &&
        (await deps.ssoRequired(candidate.email.toLowerCase()))
      ) {
        if (deps.breakGlass === undefined) return ssoRequired(candidate.id);
        enforcedEmail = candidate.email.toLowerCase();
      }
      /** `step` null: a password-only sign-in, which records no TOTP step; `mfa` says why. */
      const signIn = async (
        user: NonNullable<typeof candidate>,
        totpStep: number | null,
        mfa: 'demo_account' | 'not_enrolled' = 'demo_account',
      ): Promise<Result<SignedIn>> => {
        const glass = enforcedEmail === null ? {} : { break_glass: true };
        const lifetimes = await lifetimesFor();
        return deps.uow.transaction(async ({ users, sessions, throttle, audit }) => {
          if (totpStep !== null && !(await users.acceptTotpStep(user.id, totpStep))) {
            return fail<SignedIn>('unauthorized', WRONG);
          }
          await throttle.recordSuccess(account);
          const opened = await openSession(sessions, user, 'local', {
            lifetimes,
            nowMs: now(),
            userAgent: attempt.userAgent,
          });
          await recordSignIn(audit, trail, user.id, {
            method: 'local',
            session_id: opened.sessionId,
            ...(totpStep === null ? { mfa } : {}),
            ...glass,
          });
          return ok(opened);
        });
      };
      let passwordOk: boolean;
      try {
        passwordOk = await deps.hasher.verify(
          candidate?.passwordHash ?? (await dummyHash()),
          attempt.password,
        );
      } catch (err) {
        // A broken hash check is the server's fault (D-1312): audited and logged, the lockout
        // not fed, and the person told nothing about the account.
        deps.log?.error?.({ err, account_ref: accountRef }, 'local sign-in password check failed');
        audited(trail, {
          outcome: 'failure',
          method: 'local',
          reason: 'hash_check_failed',
          accountRef,
          ...(candidate === null ? {} : { userId: candidate.id }),
        });
        return {
          ok: false,
          error: { code: 'internal_error', message: 'Internal error' },
          accountRef,
          notes: [{ event: 'login_failed', reason: 'hash_check_failed' }],
        };
      }
      if (enforcedEmail !== null) {
        // Each refusal goes through the lockout like any failed attempt, so no address locks
        // differently from another: an unknown one, a wrong password and a right one alike.
        if (candidate === null) return refuse('unknown_email', undefined, 'sso_required');
        if (!passwordOk) return refuse('wrong_password', candidate.id, 'sso_required');
        if (
          deps.breakGlass === undefined ||
          !(await deps.breakGlass(candidate.id, enforcedEmail))
        ) {
          return refuse('sso_required', candidate.id, 'sso_required');
        }
      }
      if (candidate === null) return refuse('unknown_email');
      if (!passwordOk) return refuse('wrong_password', candidate.id);
      if (candidate.disabledAt !== null) return refuse('user_disabled', candidate.id);
      if (deps.requireVerifiedEmail === true && !candidate.emailVerified) {
        audited(trail, {
          outcome: 'denied',
          method: 'local',
          reason: 'email_unverified',
          accountRef,
          userId: candidate.id,
        });
        return {
          ok: false,
          error: {
            code: 'email_unverified',
            message: 'Verify your email first: open the link we sent, or ask for a new one',
          },
          accountRef,
          notes: [{ event: 'login_failed', reason: 'email_unverified', userId: candidate.id }],
        };
      }
      if (demoAccount !== undefined) {
        // Asked on every sign-in, so a role raised after setup turns the password-only path off.
        if (!(await demoAccount.mayUsePasswordOnly(candidate.id))) {
          return refuse('demo_account_role', candidate.id);
        }
        const opened = await signIn(candidate, null);
        return opened.ok
          ? { ok: true, value: opened.value, accountRef }
          : refuse('reused_code', candidate.id);
      }
      if (candidate.totp === null) {
        if (deps.totpOptional !== true || enforcedEmail !== null) {
          return refuse('totp_not_enrolled', candidate.id);
        }
        // A null step records nothing, so this sign-in can't lose a race and always opens.
        const opened = await signIn(candidate, null, 'not_enrolled');
        if (!opened.ok) throw new Error('a password-only sign-in has no step to lose');
        return { ok: true, value: opened.value, accountRef };
      }
      if (attempt.code === undefined) return refuse('wrong_code', candidate.id);
      let secret: Buffer;
      try {
        secret = vault.open(candidate.id, candidate.totp);
      } catch (err) {
        // A missing or wrong KEK is the operator's to fix, not the person's: no failure counts.
        deps.log?.warn(
          { err, user_id: candidate.id },
          'local sign-in could not open the TOTP secret; check RELAY_SECRETS_KEK',
        );
        // Recorded like a refusal, so the audit trail shows it, but the lockout isn't fed.
        audited(trail, {
          outcome: 'failure',
          method: 'local',
          reason: 'secrets_unavailable',
          accountRef,
          userId: candidate.id,
        });
        return {
          ok: false,
          error: {
            code: 'secrets_unavailable',
            message: 'Sign-in is unavailable. Try again later.',
          },
          accountRef,
          notes: [{ event: 'login_failed', reason: 'secrets_unavailable', userId: candidate.id }],
        };
      }
      const step = verifyTotp(secret, attempt.code, now());
      if (step === null) return refuse('wrong_code', candidate.id);
      if (step <= candidate.totpLastStep) return refuse('reused_code', candidate.id);
      const signed = await signIn(candidate, step);
      // A code that lost a race against itself.
      if (!signed.ok) return refuse('reused_code', candidate.id);
      return { ok: true, value: signed.value, accountRef };
    },

    async current(token) {
      const lifetimes = await lifetimesFor();
      return deps.uow.transaction(async ({ sessions }) => {
        const found = await sessions.findActive(
          hashSessionToken(token),
          lifetimes.idleSeconds,
          lifetimes.absoluteSeconds,
        );
        if (found === null) return fail('unauthorized', 'No active session');
        const { id, email, displayName } = found.user;
        return ok(sessionDetails({ id, email, displayName }, found.session, lifetimes));
      });
    },

    logout: (token, trail = NO_TRAIL, reason) =>
      deps.uow.transaction(async ({ sessions, audit }) => {
        const ended = await sessions.deleteByToken(hashSessionToken(token));
        // Logging out of nothing changed nothing, so it leaves no row.
        if (ended !== null) {
          await recordAudit(audit, authSource(trail, ended.userId), {
            area: 'auth',
            action: 'logout',
            targetType: 'session',
            targetId: ended.sessionId,
            summary: reason === undefined ? {} : { reason },
          });
        }
        return ok(ended);
      }),
  };
}
