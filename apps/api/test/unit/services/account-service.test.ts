import { describe, expect, it, vi } from 'vitest';
import type { AccountProfile, LoginAdmission, UnitOfWork } from '@relay/db';
import type { PasswordHasher } from '../../../src/lib/password.js';
import {
  createAccountService,
  type AccountRepositories,
} from '../../../src/services/account-service.js';

const NOW = Date.parse('2026-12-10T06:00:00Z');
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

function setup(opts: {
  profile?: Partial<AccountProfile>;
  setPassword?: boolean;
  installIssuer?: string;
  tenancy?: 'single' | 'multi';
}) {
  const profile: AccountProfile = {
    id: 'usr_1',
    email: 'ada@example.com',
    displayName: null,
    emailVerified: true,
    createdAt: new Date(NOW - 86_400_000),
    passwordHash: HASH,
    totpEnabled: false,
    ...opts.profile,
  };
  const repos = {
    account: {
      markEmailVerified: vi.fn(() => Promise.resolve(true)),
      endAllSessions: vi.fn(() => Promise.resolve(0)),
      deleteAccount: vi.fn(() => Promise.resolve('deleted' as const)),
      signUp: vi.fn(() => Promise.resolve('created' as const)),
      signUpWithProvider: vi.fn(() => Promise.resolve('created' as const)),
      profile: vi.fn(() => Promise.resolve(profile)),
      identities: vi.fn(() =>
        Promise.resolve([
          {
            issuer: 'https://accounts.google.com',
            email: 'ada@gmail.com',
            linkedAt: new Date(NOW),
          },
          { issuer: 'https://github.com', email: 'ada@users.github', linkedAt: new Date(NOW) },
        ]),
      ),
      soleOwnerOf: vi.fn(() => Promise.resolve([])),
      rename: vi.fn(() => Promise.resolve(true)),
      setPassword: vi.fn(() => Promise.resolve(opts.setPassword ?? true)),
      endOtherSessions: vi.fn(() => Promise.resolve(0)),
      unlinkIdentity: vi.fn(() => Promise.resolve('unlinked' as const)),
    },
    totp: { inSharedOrg: vi.fn(() => Promise.resolve(false)) },
    throttle: {
      admit: vi.fn(() => Promise.resolve<LoginAdmission>({ allowed: true })),
      recordFailure: vi.fn(() => Promise.resolve(false)),
      recordSuccess: vi.fn(() => Promise.resolve()),
      sweep: vi.fn(() => Promise.resolve(0)),
    },
    audit: { append: vi.fn(() => Promise.resolve()) },
  } satisfies AccountRepositories;
  const uow: UnitOfWork<AccountRepositories> = { transaction: (fn) => fn(repos) };
  const hasher: PasswordHasher = {
    hash: () => Promise.resolve(HASH),
    verify: () => Promise.resolve(true),
  };
  const service = createAccountService({
    uow,
    hasher,
    tenancy: opts.tenancy ?? 'multi',
    now: () => NOW,
    ...(opts.installIssuer === undefined ? {} : { installIssuer: opts.installIssuer }),
  });
  return { service, repos };
}

const caller = (signedInMinutesAgo = 1) => ({
  userId: 'usr_1',
  sessionId: 'ses_1',
  signedInAt: new Date(NOW - signedInMinutesAgo * 60_000),
});

describe('account service (REQ-726, D-2132)', () => {
  it("REQ-726: the install's own OIDC issuer is not listed as a link, even when it is Google", async () => {
    const { service } = setup({ installIssuer: 'https://accounts.google.com/' });
    const res = await service.get(caller());
    expect(res.ok && res.value.identities.map((i) => i.provider)).toEqual(['github']);
  });

  it('REQ-726: a password change that lost a race answers revision_conflict and ends no session', async () => {
    const { service, repos } = setup({ setPassword: false });
    const res = await service.changePassword(caller(), {
      currentPassword: 'current password here',
      newPassword: 'violet kettle lantern meadow',
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'revision_conflict' } });
    expect(repos.account.endOtherSessions).not.toHaveBeenCalled();
  });

  it('REQ-726: a first password needs a recent sign-in, so a stolen old session cannot add one', async () => {
    const stale = setup({ profile: { passwordHash: null } });
    const old = await stale.service.changePassword(caller(11), {
      newPassword: 'violet kettle lantern meadow',
    });
    expect(old).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(stale.repos.account.setPassword).not.toHaveBeenCalled();
    const fresh = setup({ profile: { passwordHash: null } });
    const res = await fresh.service.changePassword(caller(2), {
      newPassword: 'violet kettle lantern meadow',
    });
    expect(res.ok).toBe(true);
    expect(fresh.repos.account.setPassword).toHaveBeenCalledWith('usr_1', null, HASH);
  });
});
