import { describe, expect, it } from 'vitest';
import type {
  LoginAdmission,
  LoginCandidate,
  LoginThrottleRepository,
  SessionRepository,
  UnitOfWork,
  UserRepository,
} from '@relay/db';
import type { PasswordHasher } from '../../../src/lib/password.js';
import {
  createAuthSampler,
  createInFlight,
  type AuthSampler,
} from '../../../src/services/auth-audit.js';
import { fakeAudit } from '../../support/audit-fakes.js';
import {
  accountKey,
  createLoginService,
  DEFAULT_LOGIN_THROTTLE,
  DEFAULT_SESSION_LIFETIMES,
  type LoginRepositories,
} from '../../../src/services/login-service.js';

function setup(
  admission: LoginAdmission,
  sampler?: AuthSampler,
  log?: { warn(obj: object, msg: string): void; error?(obj: object, msg: string): void },
  verify: () => Promise<boolean> = () => Promise.resolve(false),
  ssoRequired?: (email: string) => Promise<boolean>,
  extra: {
    readonly candidate?: LoginCandidate;
    readonly breakGlass?: (userId: string, email: string) => Promise<boolean>;
    readonly totpOptional?: boolean;
  } = {},
) {
  const admitted: Buffer[] = [];
  const calls = { verify: 0, findLoginCandidate: 0, recordFailure: 0, admitted };
  const throttle: LoginThrottleRepository = {
    admit: (key) => {
      calls.admitted.push(key);
      return Promise.resolve(admission);
    },
    recordFailure: () => {
      calls.recordFailure += 1;
      return Promise.resolve(false);
    },
    recordSuccess: () => Promise.resolve(),
    sweep: () => Promise.resolve(0),
  };
  const unused = (): Promise<never> => Promise.reject(new Error('not used by these tests'));
  const users: UserRepository = {
    hasTotp: unused,
    findLoginCandidate: () => {
      calls.findLoginCandidate += 1;
      return Promise.resolve(extra.candidate ?? null);
    },
    acceptTotpStep: unused,
    get: unused,
    findByEmail: unused,
    findByIdentity: unused,
    linkIdentity: unused,
    createLocal: unused,
    createSsoOnly: unused,
    totpSecrets: unused,
    storeTotp: unused,
  };
  const sessions: SessionRepository = {
    create: unused,
    findActive: unused,
    touch: unused,
    deleteByToken: unused,
  };
  const audit = fakeAudit();
  const repos: LoginRepositories = { users, sessions, throttle, audit };
  const uow: UnitOfWork<LoginRepositories> = { transaction: (fn) => fn(repos) };
  const hasher: PasswordHasher = {
    hash: () => Promise.resolve('$argon2id$dummy'),
    verify: () => {
      calls.verify += 1;
      return verify();
    },
  };
  const service = createLoginService({
    uow,
    hasher,
    lifetimes: DEFAULT_SESSION_LIFETIMES,
    throttlePolicy: DEFAULT_LOGIN_THROTTLE,
    ...(sampler === undefined ? {} : { sampler }),
    ...(log === undefined ? {} : { log }),
    ...(ssoRequired === undefined ? {} : { ssoRequired }),
    ...(extra.breakGlass === undefined ? {} : { breakGlass: extra.breakGlass }),
    ...(extra.totpOptional === undefined ? {} : { totpOptional: extra.totpOptional }),
  });
  return { calls, service, audit };
}

/** Refusal rows are written after the answer; this lets them land. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const attempt = { email: 'Ops@Example.com', password: 'pw', code: '123456', userAgent: null };

describe('login service throttle', () => {
  it('REQ-216: a locked account is refused before the user is read or a password verified', async () => {
    const { calls, service } = setup({
      allowed: false,
      reason: 'locked',
      retryAfterSeconds: 42,
    });
    const res = await service.login(attempt);
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'rate_limited' },
      retryAfterSeconds: 42,
      notes: [{ event: 'login_throttled', reason: 'locked' }],
    });
    expect(calls.findLoginCandidate).toBe(0);
    expect(calls.verify).toBe(0);
  });

  it('REQ-216: the account key is the SHA-256 of the lowercased email, and the ref its first 16 hex', async () => {
    const { calls, service } = setup({ allowed: true });
    const res = await service.login(attempt);
    expect(calls.admitted[0]).toEqual(accountKey('ops@example.com'));
    expect(res.accountRef).toBe(accountKey('OPS@EXAMPLE.COM').toString('hex').slice(0, 16));
    expect(res).toMatchObject({
      ok: false,
      notes: [{ event: 'login_failed', reason: 'unknown_email' }],
    });
    // An unknown email still costs one verify, so timing doesn't tell it apart.
    expect(calls.verify).toBe(1);
  });
});

describe('login under org SSO enforcement (REQ-736 part three)', () => {
  it('REQ-736: an email whose org enforces its provider is told to use SSO, before any password check', async () => {
    const asked: string[] = [];
    const { calls, service } = setup({ allowed: true }, undefined, undefined, undefined, (e) => {
      asked.push(e);
      return Promise.resolve(e.toLowerCase().endsWith('@example.com'));
    });
    expect(await service.login(attempt)).toMatchObject({
      ok: false,
      error: { code: 'sso_required' },
      notes: [{ event: 'login_failed', reason: 'sso_required' }],
    });
    expect(asked).toEqual(['ops@example.com']);
    expect(calls).toMatchObject({ verify: 0, findLoginCandidate: 0, recordFailure: 0 });
    expect(await service.login({ ...attempt, email: 'ops@other.test' })).toMatchObject({
      error: { code: 'unauthorized' },
    });
  });
});

describe('break-glass owners under enforced SSO (REQ-736 part four)', () => {
  const owner = (over: Partial<LoginCandidate> = {}): LoginCandidate => ({
    id: 'usr_boss',
    email: 'boss@acme.test',
    displayName: null,
    disabledAt: null,
    passwordHash: '$argon2id$boss',
    totp: { kind: 'raw', secret: Buffer.alloc(20, 1) },
    totpLastStep: 0,
    emailVerified: true,
    ...over,
  });
  const enforced = (email: string) => Promise.resolve(email.endsWith('@acme.test'));
  const inDomain = { ...attempt, email: 'boss@acme.test' };

  it('REQ-736: an unknown address, a wrong password and a right one that is no way in all read sso_required and count alike', async () => {
    const cases = [
      { candidate: undefined, verify: false, glass: false },
      { candidate: owner(), verify: false, glass: true },
      { candidate: owner(), verify: true, glass: false },
    ];
    for (const c of cases) {
      const asked: string[] = [];
      const { calls, service } = setup(
        { allowed: true },
        undefined,
        undefined,
        () => Promise.resolve(c.verify),
        enforced,
        {
          ...(c.candidate === undefined ? {} : { candidate: c.candidate }),
          breakGlass: (_id, email) => {
            asked.push(email);
            return Promise.resolve(c.glass);
          },
        },
      );
      expect(await service.login(inDomain)).toMatchObject({
        ok: false,
        error: { code: 'sso_required' },
      });
      // The same hash check and the same lockout count on every path.
      expect(calls).toMatchObject({ verify: 1, recordFailure: 1 });
      // Only an account whose password was right is asked about.
      expect(asked).toEqual(c.candidate !== undefined && c.verify ? ['boss@acme.test'] : []);
    }
  });

  it('REQ-736: a break-glass owner still needs the code, even where TOTP is optional, and its refusal reads sso_required', async () => {
    for (const over of [{}, { totp: null }] as const) {
      const { calls, service } = setup(
        { allowed: true },
        undefined,
        undefined,
        () => Promise.resolve(true),
        enforced,
        { candidate: owner(over), breakGlass: () => Promise.resolve(true), totpOptional: true },
      );
      const noCode = { email: inDomain.email, password: inDomain.password, userAgent: null };
      expect(await service.login(noCode)).toMatchObject({
        ok: false,
        error: { code: 'sso_required' },
      });
      expect(calls.recordFailure).toBe(1);
    }
  });

  it('REQ-736: the stored address decides when it folds differently from what was typed', async () => {
    const asked: string[] = [];
    const { service } = setup(
      { allowed: true },
      undefined,
      undefined,
      () => Promise.resolve(true),
      (email) => Promise.resolve(email === 'boss@acme.test'),
      {
        candidate: owner(),
        breakGlass: (_id, email) => {
          asked.push(email);
          return Promise.resolve(false);
        },
      },
    );
    expect(await service.login({ ...attempt, email: 'bo\u017fs@acme.test' })).toMatchObject({
      error: { code: 'sso_required' },
    });
    expect(asked).toEqual(['boss@acme.test']);
  });
});

describe('login when the password check itself fails (D-1312)', () => {
  it('REQ-215: a hash check fault answers internal_error, writes an auth row and feeds no lockout', async () => {
    const logged: string[] = [];
    const log = {
      warn: () => undefined,
      error: (_o: object, msg: string) => void logged.push(msg),
    };
    const { calls, service, audit } = setup({ allowed: true }, undefined, log, () =>
      Promise.reject(new Error('argon2 binding failed')),
    );
    const res = await service.login({ ...attempt, trail: { requestId: 'req-9', traceId: null } });
    await settle();
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'internal_error' },
      notes: [{ event: 'login_failed', reason: 'hash_check_failed' }],
    });
    expect(calls.recordFailure).toBe(0);
    expect(logged).toHaveLength(1);
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({
      area: 'auth',
      action: 'login',
      outcome: 'failure',
      summary: { reason: 'hash_check_failed' },
    });
  });
});

describe('login audit rows (REQ-215, D-303)', () => {
  const trail = { requestId: 'req-1', traceId: null };
  const ref = accountKey('ops@example.com').toString('hex').slice(0, 16);

  it('REQ-215: a throttled sign-in is a denied, anonymous auth row with only the email hash', async () => {
    const { service, audit } = setup({ allowed: false, reason: 'locked', retryAfterSeconds: 9 });
    await service.login({ ...attempt, trail });
    await settle();
    expect(audit.events).toEqual([
      {
        actorType: 'system',
        actorId: null,
        channel: 'console',
        requestId: 'req-1',
        traceId: null,
        area: 'auth',
        action: 'login',
        targetType: null,
        targetId: null,
        outcome: 'denied',
        summary: { method: 'local', reason: 'locked', account_ref: ref },
      },
    ]);
    expect(JSON.stringify(audit.events)).not.toMatch(/example\.com/i);
  });

  it('REQ-215: an unknown email is a failure row; past the sample, rows stop and the next counts the gap', async () => {
    let t = 0;
    const sampler = createAuthSampler({ perWindow: 2, windowMs: 1_000, now: () => t });
    const { service, audit } = setup({ allowed: true }, sampler);
    for (let i = 0; i < 5; i += 1) await service.login({ ...attempt, trail });
    await settle();
    expect(audit.events).toHaveLength(2);
    expect(audit.events[0]).toMatchObject({
      outcome: 'failure',
      targetId: null,
      summary: { method: 'local', reason: 'unknown_email', account_ref: ref },
    });
    t = 1_000;
    await service.login({ ...attempt, trail });
    await settle();
    expect(audit.events).toHaveLength(3);
    expect(audit.events[2]?.summary).toMatchObject({ unsampled_before: 3 });
  });
});

describe('login audit failures (D-303)', () => {
  it('REQ-216: a refusal row that fails to write leaves the 401 and its security notes, and is logged', async () => {
    const warned: string[] = [];
    const { service, audit } = setup({ allowed: true }, undefined, {
      warn: (_obj, msg) => warned.push(msg),
    });
    audit.append = () => Promise.reject(new Error('database gone'));
    const res = await service.login(attempt);
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'unauthorized' },
      notes: [{ event: 'login_failed', reason: 'unknown_email' }],
    });
    await settle();
    expect(warned).toEqual(['auth audit row not written']);
  });
});

describe('refusal writes in flight', () => {
  it('REQ-215: drain waits for writes started after their answer, failed ones included', async () => {
    const inFlight = createInFlight();
    let landed = 0;
    inFlight.add(
      new Promise<void>((resolve) => {
        setTimeout(() => {
          landed += 1;
          resolve();
        }, 20);
      }),
    );
    inFlight.add(Promise.reject(new Error('lost')).catch(() => undefined));
    await inFlight.drain();
    expect(landed).toBe(1);
  });
});

describe('auth sampler', () => {
  it('REQ-215: kinds are counted apart and the gap is reported once', () => {
    let t = 0;
    const s = createAuthSampler({ perWindow: 1, windowMs: 100, now: () => t });
    expect(s.take('unknown_email')).toEqual({ write: true, skipped: 0 });
    expect(s.take('unknown_email')).toEqual({ write: false, skipped: 1 });
    expect(s.take('login_throttled')).toEqual({ write: true, skipped: 0 });
    t = 150;
    expect(s.take('unknown_email')).toEqual({ write: true, skipped: 1 });
    expect(s.take('unknown_email')).toEqual({ write: false, skipped: 1 });
  });
});
