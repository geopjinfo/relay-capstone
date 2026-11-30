import { describe, expect, it } from 'vitest';
import type {
  LoginAdmission,
  LoginThrottleRepository,
  SessionRepository,
  UnitOfWork,
  UserRepository,
} from '@relay/db';
import type { PasswordHasher } from '../../../src/lib/password.js';
import {
  accountKey,
  createLoginService,
  DEFAULT_LOGIN_THROTTLE,
  DEFAULT_SESSION_LIFETIMES,
  type LoginRepositories,
} from '../../../src/services/login-service.js';

function setup(admission: LoginAdmission) {
  const admitted: Buffer[] = [];
  const calls = { verify: 0, findLoginCandidate: 0, admitted };
  const throttle: LoginThrottleRepository = {
    admit: (key) => {
      calls.admitted.push(key);
      return Promise.resolve(admission);
    },
    recordFailure: () => Promise.resolve(false),
    recordSuccess: () => Promise.resolve(),
    sweep: () => Promise.resolve(0),
  };
  const unused = (): Promise<never> => Promise.reject(new Error('not used by these tests'));
  const users: UserRepository = {
    findLoginCandidate: () => {
      calls.findLoginCandidate += 1;
      return Promise.resolve(null);
    },
    acceptTotpStep: unused,
    get: unused,
    findByEmail: unused,
    findByIdentity: unused,
    linkIdentity: unused,
    createLocal: unused,
    createSsoOnly: unused,
  };
  const sessions: SessionRepository = {
    create: unused,
    findActive: unused,
    touch: unused,
    deleteByToken: unused,
  };
  const repos: LoginRepositories = { users, sessions, throttle };
  const uow: UnitOfWork<LoginRepositories> = { transaction: (fn) => fn(repos) };
  const hasher: PasswordHasher = {
    hash: () => Promise.resolve('$argon2id$dummy'),
    verify: () => {
      calls.verify += 1;
      return Promise.resolve(false);
    },
  };
  const service = createLoginService({
    uow,
    hasher,
    lifetimes: DEFAULT_SESSION_LIFETIMES,
    throttlePolicy: DEFAULT_LOGIN_THROTTLE,
  });
  return { calls, service };
}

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
