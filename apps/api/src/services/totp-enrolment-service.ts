import { createHash } from 'node:crypto';
import type {
  AuditRepository,
  LoginThrottlePolicy,
  LoginThrottleRepository,
  StoredTotp,
  TotpRepository,
  UnitOfWork,
} from '@relay/db';
import { base32Encode, generateTotpSecret, otpauthUri, verifyTotp } from '../lib/totp.js';
import type { PasswordHasher } from '../lib/password.js';
import type { TotpVault } from '../lib/totp-vault.js';
import { authSource, NO_TRAIL, type AuthTrail } from './auth-audit.js';
import { recordAudit } from './audit.js';
import { DEFAULT_LOGIN_THROTTLE } from './login-service.js';
import { fail, ok, type Result } from './result.js';

export interface TotpRepositories {
  readonly totp: TotpRepository;
  readonly throttle: LoginThrottleRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface TotpSetup {
  readonly secret: string;
  readonly otpauthUri: string;
  readonly expiresAt: Date;
}

export interface AccountUser {
  readonly id: string;
  readonly email: string;
}

export interface TotpEnrolmentService {
  /** Asks for the password, so a stolen session alone can't put an attacker's app on the account. */
  begin(user: AccountUser, password: string): Promise<Result<TotpSetup>>;
  confirm(user: AccountUser, code: string, trail?: AuthTrail): Promise<Result<null>>;
  disable(user: AccountUser, code: string, trail?: AuthTrail): Promise<Result<null>>;
  /**
   * Checks a current code from the person's app, under the same throttle, for a step that needs
   * one such as deleting the account. The step isn't marked used: the caller's change is final.
   */
  proveCode(user: AccountUser, code: string): Promise<Result<null>>;
  /** Deletes set-ups that lapsed over an hour ago, a batch at a time; how many went. */
  sweep(): Promise<number>;
}

/** Ten minutes to scan the code and type one back; then the set-up starts again. */
export const TOTP_SETUP_TTL_SECONDS = 600;

const WRONG = 'That code is wrong or was already used';
const LAPSED = 'No TOTP set-up is waiting; start again';
const THROTTLED = 'Too many wrong codes. Try again later.';
const WRONG_PASSWORD = 'That password is wrong';
const NO_PASSWORD = 'Set a password before turning on TOTP';
const SWEEP_BATCH = 50;

/** Its own throttle key per user, apart from the sign-in one, so a guess here can't lock sign-in. */
const throttleKey = (userId: string): Buffer =>
  createHash('sha256').update(`totp_setup\n${userId}`, 'utf8').digest();

/**
 * TOTP from the account page (REQ-725, D-2130). Setting it up is two steps: `begin` stores a new
 * secret aside and shows it once; `confirm` moves it into the credentials only after a code from
 * the app matches, so a mistyped secret never locks anyone out. Turning it off needs a current
 * code, and is refused in single mode (TOTP is how local login works there) and in multi mode
 * once one of the person's orgs has another member (D-V3-6). Wrong codes feed a throttle of their
 * own, the sign-in policy's numbers on a separate key.
 */
export function createTotpEnrolmentService(deps: {
  readonly uow: UnitOfWork<TotpRepositories>;
  readonly vault: TotpVault;
  readonly hasher: Pick<PasswordHasher, 'verify'>;
  readonly tenancy: 'single' | 'multi';
  readonly throttlePolicy?: LoginThrottlePolicy;
  readonly ttlSeconds?: number;
  readonly now?: () => number;
  readonly log?: { warn(obj: object, msg: string): void };
}): TotpEnrolmentService {
  const policy = deps.throttlePolicy ?? DEFAULT_LOGIN_THROTTLE;
  const ttl = deps.ttlSeconds ?? TOTP_SETUP_TTL_SECONDS;
  const now = deps.now ?? Date.now;

  const admit = async (userId: string): Promise<Result<null>> => {
    const { admission } = await deps.uow.transaction(async ({ throttle }) => ({
      ok: true,
      admission: await throttle.admit(throttleKey(userId), policy),
    }));
    if (admission.allowed) return ok(null);
    return {
      ok: false,
      error: {
        code: 'rate_limited',
        message: THROTTLED,
        retryAfterSeconds: admission.retryAfterSeconds,
      },
    };
  };

  const refuse = async <T>(
    userId: string,
    code: 'totp_code_invalid' | 'password_incorrect',
    message: string,
  ): Promise<Result<T>> => {
    await deps.uow.transaction(async ({ throttle }) => {
      await throttle.recordFailure(throttleKey(userId), policy);
      return { ok: true };
    });
    return fail(code, message);
  };
  const wrongCode = (userId: string, message = WRONG) =>
    refuse<null>(userId, 'totp_code_invalid', message);

  /** The secret, or null when the KEK that sealed it isn't configured; the operator's to fix. */
  const open = (userId: string, stored: StoredTotp): Buffer | null => {
    try {
      return deps.vault.open(userId, stored);
    } catch (err) {
      deps.log?.warn(
        { err, user_id: userId },
        'could not open a TOTP secret; check RELAY_SECRETS_KEK',
      );
      return null;
    }
  };
  const unavailable = () =>
    fail<null>('secrets_unavailable', 'TOTP is unavailable right now. Try again later.');

  return {
    async begin(user, password) {
      const admitted = await admit(user.id);
      if (!admitted.ok) return admitted;
      const { state } = await deps.uow.transaction(async ({ totp }) => ({
        ok: true,
        state: await totp.state(user.id),
      }));
      if (state === null) return fail('password_required', NO_PASSWORD);
      if (state.totp !== null) return fail('totp_already_enabled', 'TOTP is already on');
      // Outside any transaction: argon2 takes tens of milliseconds (D-288).
      if (!(await deps.hasher.verify(state.passwordHash, password))) {
        return refuse(user.id, 'password_incorrect', WRONG_PASSWORD);
      }
      const secret = generateTotpSecret();
      return deps.uow.transaction(async ({ totp }) => {
        await totp.sweep(SWEEP_BATCH);
        const expiresAt = await totp.begin(user.id, deps.vault.seal(user.id, secret), ttl);
        return ok({
          secret: base32Encode(secret),
          otpauthUri: otpauthUri(secret, user.email),
          expiresAt,
        });
      });
    },

    async confirm(user, code, trail = NO_TRAIL) {
      const admitted = await admit(user.id);
      if (!admitted.ok) return admitted;
      const { pending } = await deps.uow.transaction(async ({ totp }) => ({
        ok: true,
        pending: await totp.pending(user.id),
      }));
      if (pending?.expired === true) {
        // A lapsed secret is never needed again, so it goes now rather than at the next sweep.
        await deps.uow.transaction(async ({ totp }) => ({
          ok: true,
          gone: await totp.abandon(user.id, { lapsedOnly: true }),
        }));
      }
      if (pending === null || pending.expired) return wrongCode(user.id, LAPSED);
      const secret = open(user.id, pending.totp);
      if (secret === null) return unavailable();
      const step = verifyTotp(secret, code, now());
      if (step === null) return wrongCode(user.id);
      // Begun before a KEK was set: seal it now, so a raw secret never reaches the credentials.
      const stored =
        deps.vault.sealing && pending.totp.kind === 'raw'
          ? deps.vault.seal(user.id, secret)
          : pending.totp;
      const done = await deps.uow.transaction(async ({ totp, throttle, audit }) => {
        // Fills the TOTP columns only while they are empty, so of two confirms at once exactly
        // one stores its secret.
        if (!(await totp.enable(user.id, stored, step))) {
          const state = await totp.state(user.id);
          return state === null
            ? fail<'done'>('password_required', NO_PASSWORD)
            : fail<'done'>('totp_already_enabled', 'TOTP is already on');
        }
        await totp.abandon(user.id);
        await throttle.recordSuccess(throttleKey(user.id));
        await recordAudit(audit, authSource(trail, user.id), {
          area: 'auth',
          action: 'totp_enabled',
          targetType: 'user',
          targetId: user.id,
          summary: {},
        });
        return ok<'done'>('done');
      });
      return done.ok ? ok(null) : done;
    },

    async sweep() {
      const { count } = await deps.uow.transaction(async ({ totp }) => ({
        ok: true,
        count: await totp.sweep(SWEEP_BATCH),
      }));
      return count;
    },

    async proveCode(user, code) {
      const admitted = await admit(user.id);
      if (!admitted.ok) return admitted;
      const { state } = await deps.uow.transaction(async ({ totp }) => ({
        ok: true,
        state: await totp.state(user.id),
      }));
      const stored = state?.totp ?? null;
      if (state === null || stored === null) return wrongCode(user.id);
      const secret = open(user.id, stored);
      if (secret === null) return unavailable();
      const step = verifyTotp(secret, code, now());
      if (step === null || step <= state.lastStep) return wrongCode(user.id);
      await deps.uow.transaction(async ({ throttle }) => {
        await throttle.recordSuccess(throttleKey(user.id));
        return { ok: true };
      });
      return ok(null);
    },

    async disable(user, code, trail = NO_TRAIL) {
      if (deps.tenancy === 'single') {
        return fail('totp_required', 'Local sign-in on this install always uses TOTP');
      }
      const admitted = await admit(user.id);
      if (!admitted.ok) return admitted;
      const read = await deps.uow.transaction(async ({ totp }) => ({
        ok: true,
        state: await totp.state(user.id),
        shared: await totp.inSharedOrg(user.id),
      }));
      if (read.state === null) {
        return fail('password_required', 'This account has no password, so no TOTP to turn off');
      }
      const stored = read.state.totp;
      // Already off: nothing to do, and nothing to prove.
      if (stored === null) return ok(null);
      if (read.shared) {
        return fail('totp_required', 'An org you belong to has other members, so TOTP stays on');
      }
      const secret = open(user.id, stored);
      if (secret === null) return unavailable();
      const step = verifyTotp(secret, code, now());
      if (step === null || step <= read.state.lastStep) return wrongCode(user.id);
      const done = await deps.uow.transaction(async ({ totp, throttle, audit }) => {
        // Fenced in the database: another request used this step or changed the secret since
        // the read above.
        if (!(await totp.disable(user.id, stored, step))) {
          return fail<'done'>('totp_code_invalid', WRONG);
        }
        await throttle.recordSuccess(throttleKey(user.id));
        await recordAudit(audit, authSource(trail, user.id), {
          area: 'auth',
          action: 'totp_disabled',
          targetType: 'user',
          targetId: user.id,
          summary: {},
        });
        return ok<'done'>('done');
      });
      return done.ok ? ok(null) : done;
    },
  };
}
