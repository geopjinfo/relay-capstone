import { randomBytes, randomUUID } from 'node:crypto';
import type { SessionMethod, SessionRepository, UnitOfWork, UserRepository } from '@relay/db';
import type { PasswordHasher } from '../lib/password.js';
import { hashSessionToken, mintSessionToken } from '../lib/session-token.js';
import { verifyTotp } from '../lib/totp.js';
import { fail, ok, type Result } from './result.js';

export interface LoginRepositories {
  readonly users: UserRepository;
  readonly sessions: SessionRepository;
}

export interface SessionLifetimes {
  readonly idleSeconds: number;
  readonly absoluteSeconds: number;
}

/**
 * ASVS 5.0 L2's ceilings (V7.3): 30 minutes idle, 12 hours absolute. The config can shorten
 * or lengthen them (RELAY_SESSION_IDLE_MINUTES, RELAY_SESSION_ABSOLUTE_HOURS).
 */
export const DEFAULT_SESSION_LIFETIMES: SessionLifetimes = {
  idleSeconds: 30 * 60,
  absoluteSeconds: 12 * 60 * 60,
};

export interface SessionDetails {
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
  readonly code: string;
  readonly userAgent: string | null;
}

export interface LoginService {
  login(attempt: LoginAttempt): Promise<Result<SignedIn>>;
  /** The session a token names, if it is still active. */
  current(token: string): Promise<Result<SessionDetails>>;
  /**
   * Deletes the session row; an unknown token is not an error, so logout is idempotent. The
   * ended session's ids, or null when there was none.
   */
  logout(
    token: string,
  ): Promise<Result<{ readonly sessionId: string; readonly userId: string } | null>>;
}

/** The session's view, shared by every way of signing in. */
export function sessionDetails(
  user: SessionDetails['user'],
  s: { method: SessionMethod; createdAt: Date; expiresAt: Date },
  lifetimes: SessionLifetimes,
): SessionDetails {
  return {
    user,
    method: s.method,
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    idleSeconds: lifetimes.idleSeconds,
  };
}

const MAX_USER_AGENT = 256;

/**
 * Creates a session for a user who has just proved who they are, inside the caller's
 * transaction. The token is returned once, for the cookie; only its hash is stored.
 */
export async function openSession(
  sessions: SessionRepository,
  user: SessionDetails['user'],
  method: SessionMethod,
  opts: { lifetimes: SessionLifetimes; nowMs: number; userAgent: string | null },
): Promise<SignedIn> {
  const minted = mintSessionToken();
  const created = await sessions.create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId: user.id,
    method,
    expiresAt: new Date(opts.nowMs + opts.lifetimes.absoluteSeconds * 1_000),
    userAgent: opts.userAgent?.slice(0, MAX_USER_AGENT) ?? null,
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
  /** For tests; Date.now otherwise. */
  readonly now?: () => number;
}): LoginService {
  const now = deps.now ?? Date.now;
  // Made at creation, so even the first unknown email costs one verify and no hash.
  const dummy = deps.hasher.hash(randomBytes(32).toString('base64url'));
  dummy.catch(() => undefined);
  const dummyHash = (): Promise<string> => dummy;

  const details = (
    user: SessionDetails['user'],
    s: { method: SessionMethod; createdAt: Date; expiresAt: Date },
  ): SessionDetails => sessionDetails(user, s, deps.lifetimes);

  return {
    async login(attempt) {
      const read = await deps.uow.transaction(async ({ users }) => ({
        ok: true,
        candidate: await users.findLoginCandidate(attempt.email),
      }));
      const candidate = read.candidate;
      const passwordOk = await deps.hasher.verify(
        candidate?.passwordHash ?? (await dummyHash()),
        attempt.password,
      );
      if (candidate === null || !passwordOk || candidate.disabledAt !== null) {
        return fail('unauthorized', WRONG);
      }
      const step = verifyTotp(candidate.totpSecret, attempt.code, now());
      if (step === null || step <= candidate.totpLastStep) return fail('unauthorized', WRONG);
      return deps.uow.transaction(async ({ users, sessions }) => {
        if (!(await users.acceptTotpStep(candidate.id, step))) return fail('unauthorized', WRONG);
        return ok(
          await openSession(sessions, candidate, 'local', {
            lifetimes: deps.lifetimes,
            nowMs: now(),
            userAgent: attempt.userAgent,
          }),
        );
      });
    },

    current: (token) =>
      deps.uow.transaction(async ({ sessions }) => {
        const found = await sessions.findActive(
          hashSessionToken(token),
          deps.lifetimes.idleSeconds,
        );
        if (found === null) return fail('unauthorized', 'No active session');
        const { id, email, displayName } = found.user;
        return ok(details({ id, email, displayName }, found.session));
      }),

    logout: (token) =>
      deps.uow.transaction(async ({ sessions }) =>
        ok(await sessions.deleteByToken(hashSessionToken(token))),
      ),
  };
}
