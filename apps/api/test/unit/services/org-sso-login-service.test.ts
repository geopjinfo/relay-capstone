import { describe, expect, it } from 'vitest';
import type { OrgSsoSignInRepository, UserRepository } from '@relay/db';
import type { OidcAccount, OidcProvider } from '../../../src/lib/oidc-client.js';
import type { SessionLifetimes } from '../../../src/services/login-service.js';
import { createOrgSsoLoginService } from '../../../src/services/org-sso-login-service.js';

const FLOW = { state: 's', nonceSeed: 'n', codeVerifier: 'v', maxAgeSeconds: 60 };
const ACCOUNT: OidcAccount = {
  issuer: 'https://idp.acme.test',
  subject: 'sub-1',
  email: 'new@acme.test',
  emailVerified: true,
  name: 'New',
  mfa: true,
  hostedDomain: null,
  groups: [],
  authTimeMs: Date.now(),
};
const LIFETIMES = { idleSeconds: 600, absoluteSeconds: 3_600 };

function setup(opts: {
  multi?: boolean;
  openFails?: boolean;
  identityHolder?: string | null;
  linkResult?: boolean;
  candidate?: { hasLocalLogin: boolean };
  join?: 'joined' | 'member' | 'manager';
  totpPolicy?: boolean;
  mfa?: 'amr' | 'idp';
  enforced?: boolean;
  accountMfa?: boolean;
  /** The org's provider is a SAML IdP; `unwired`: the api has no SAML factory. */
  saml?: true | 'unwired';
  /** The policy at start, and the one an admin sets while the provider answers. */
  policy?: { readonly before: SessionLifetimes; readonly after: SessionLifetimes };
  /** How long before `now` the provider last authenticated the person. */
  authAgeSeconds?: number;
  now?: number;
}) {
  const writes: string[] = [];
  const expiries: Date[] = [];
  const fixedNow = opts.now;
  let committed = true;
  let lifetimes = opts.policy?.before ?? LIFETIMES;
  const provider: OidcProvider = {
    begin: () => Promise.resolve({ url: new URL('https://idp.acme.test/auth'), flow: FLOW }),
    finish: () => {
      finishes += 1;
      if (opts.policy !== undefined) lifetimes = opts.policy.after;
      return Promise.resolve({
        ...ACCOUNT,
        mfa: opts.accountMfa ?? true,
        ...(opts.authAgeSeconds === undefined
          ? {}
          : { authTimeMs: (opts.now ?? Date.now()) - opts.authAgeSeconds * 1_000 }),
      });
    },
  };
  let finishes = 0;
  const samlMade: unknown[] = [];
  const samlRow = {
    protocol: 'saml',
    saml: { entryPoint: 'https://idp.acme.test/sso', idpIssuer: 'urn:acme', idpCerts: 'PEM' },
    mfa: opts.mfa ?? 'amr',
    enforced: opts.enforced ?? false,
  } as const;
  const lookup: Pick<OrgSsoSignInRepository, 'orgForDomain' | 'provider'> = {
    orgForDomain: (d) => Promise.resolve(d === 'acme.test' ? 'org_acme' : null),
    provider: () =>
      Promise.resolve(
        opts.saml === undefined
          ? {
              protocol: 'oidc',
              issuer: 'https://idp.acme.test',
              clientId: 'relay',
              secret: { sealed: Buffer.from('x'), kekId: 'k' },
              mfa: opts.mfa ?? 'amr',
              enforced: opts.enforced ?? false,
            }
          : samlRow,
      ),
  };
  let identityLookups = 0;
  const users: Pick<UserRepository, 'findByIdentity' | 'findByEmail' | 'hasTotp' | 'linkIdentity'> =
    {
      findByIdentity: () => {
        identityLookups += 1;
        const holder = identityLookups === 1 ? null : (opts.identityHolder ?? null);
        return Promise.resolve(
          holder === null
            ? null
            : { id: holder, email: 'h@acme.test', displayName: null, disabledAt: null },
        );
      },
      findByEmail: () =>
        Promise.resolve(
          opts.candidate === undefined
            ? null
            : {
                id: 'usr_old',
                email: 'new@acme.test',
                displayName: null,
                disabledAt: null,
                hasLocalLogin: opts.candidate.hasLocalLogin,
              },
        ),
      hasTotp: () => Promise.resolve(false),
      linkIdentity: () => {
        writes.push('link');
        return Promise.resolve(opts.linkResult ?? true);
      },
    };
  const sso: Pick<OrgSsoSignInRepository, 'join' | 'createUser'> = {
    join: () => {
      writes.push('join');
      return Promise.resolve(opts.join ?? 'joined');
    },
    createUser: () => {
      writes.push('create');
      return Promise.resolve('created');
    },
  };
  const service = createOrgSsoLoginService({
    multi: () => opts.multi ?? true,
    lookup,
    opener: {
      open: () => {
        if (opts.openFails === true) throw new Error('unknown KEK');
        return Buffer.from('secret');
      },
    },
    providers: () => provider,
    ...(opts.saml === true
      ? {
          samlProviders: (orgId: string, settings: unknown) => {
            samlMade.push([orgId, settings]);
            return provider;
          },
        }
      : {}),
    uow: {
      transaction: async (fn) => {
        try {
          return await fn({
            users,
            sso,
            sessions: {
              create: (n) => {
                writes.push('session');
                expiries.push(n.expiresAt);
                const at = new Date();
                return Promise.resolve({
                  id: n.id,
                  userId: n.userId,
                  method: n.method,
                  createdAt: at,
                  lastSeenAt: at,
                  expiresAt: n.expiresAt,
                });
              },
            },
            audit: { append: () => Promise.resolve() },
          });
        } catch (err) {
          committed = false;
          throw err;
        }
      },
    },
    lifetimesFor: () => Promise.resolve(lifetimes),
    requireTotpForAdmins: () => Promise.resolve(opts.totpPolicy ?? false),
    newUserId: () => 'usr_new',
    ...(fixedNow === undefined ? {} : { now: () => fixedNow }),
  });
  return {
    service,
    writes,
    expiries,
    committed: () => committed,
    samlMade,
    finishes: () => finishes,
  };
}

describe('org SSO sign-in service (REQ-736 part two)', () => {
  it('REQ-736: single mode and an unknown domain refuse to start', async () => {
    expect(await setup({ multi: false }).service.start('a@acme.test')).toMatchObject({
      ok: false,
      reason: 'not_configured',
    });
    expect(await setup({}).service.start('a@else.test')).toMatchObject({
      ok: false,
      reason: 'not_configured',
    });
    expect(await setup({}).service.start('a@acme.test')).toMatchObject({
      ok: true,
      orgId: 'org_acme',
    });
  });

  it('REQ-736: a secret that will not open is unavailable, not a crash', async () => {
    expect(await setup({ openFails: true }).service.start('a@acme.test')).toMatchObject({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('REQ-736: a link clash right after creating a person rolls the creation back', async () => {
    const t = setup({ linkResult: false, identityHolder: 'usr_other' });
    const res = await t.service.finish({
      protocol: 'oidc',
      callbackQuery: 'code=x&state=s',
      started: { orgId: 'org_acme', flow: FLOW },
      userAgent: null,
    });
    expect(res).toMatchObject({ ok: false, reason: 'no_account' });
    expect(t.writes).toEqual(['create', 'link']);
    expect(t.committed()).toBe(false);
  });

  const finish = (t: ReturnType<typeof setup>) =>
    t.service.finish({
      protocol: 'oidc',
      callbackQuery: 'code=x&state=s',
      started: { orgId: 'org_acme', flow: FLOW },
      userAgent: null,
    });

  it('REQ-736: a user with a local password is never linked by email', async () => {
    const t = setup({ candidate: { hasLocalLogin: true } });
    expect(await finish(t)).toMatchObject({ ok: false, reason: 'no_account', userId: 'usr_old' });
    expect(t.writes).toEqual([]);
  });

  it('REQ-736: an org owner or admin without Relay TOTP is refused under the TOTP policy', async () => {
    const t = setup({ candidate: { hasLocalLogin: false }, join: 'manager', totpPolicy: true });
    expect(await finish(t)).toMatchObject({ ok: false, reason: 'totp_enrolment_required' });
    expect(t.writes).toEqual(['join']);
  });
});

describe('org SSO enforcement (REQ-736 part three)', () => {
  const finish = (t: ReturnType<typeof setup>) =>
    t.service.finish({
      protocol: 'oidc',
      callbackQuery: 'code=x&state=s',
      started: { orgId: 'org_acme', flow: FLOW },
      userAgent: null,
    });

  it('REQ-736: a token with no amr is refused unless the org says its IdP enforces MFA', async () => {
    const amr = setup({ accountMfa: false });
    expect(await finish(amr)).toMatchObject({ ok: false, reason: 'mfa_required' });
    expect(amr.writes).toEqual([]);
    const idp = setup({ accountMfa: false, mfa: 'idp' });
    expect(await finish(idp)).toMatchObject({ ok: true });
    expect(idp.writes).toEqual(['create', 'link', 'session']);
  });

  it('REQ-736: under enforcement a password user is linked by verified email, since the password no longer works', async () => {
    const t = setup({ candidate: { hasLocalLogin: true }, enforced: true });
    expect(await finish(t)).toMatchObject({ ok: true });
    expect(t.writes).toEqual(['join', 'link', 'session']);
  });
});

describe('org SAML sign-in (REQ-737 part two)', () => {
  const finish = (t: ReturnType<typeof setup>, protocol: 'oidc' | 'saml') =>
    t.service.finish({
      protocol,
      callbackQuery: 'SAMLResponse=x&RelayState=s',
      started: { orgId: 'org_acme', flow: FLOW },
      userAgent: null,
    });

  it('REQ-737: a SAML org starts through its IdP with its settings, and says so for the flow cookie', async () => {
    const t = setup({ saml: true, mfa: 'idp' });
    expect(await t.service.start('a@acme.test')).toMatchObject({
      ok: true,
      orgId: 'org_acme',
      protocol: 'saml',
    });
    expect(t.samlMade).toEqual([
      [
        'org_acme',
        {
          entryPoint: 'https://idp.acme.test/sso',
          idpIssuer: 'urn:acme',
          idpCerts: 'PEM',
          mfa: 'idp',
        },
      ],
    ]);
    expect(await finish(t, 'saml')).toMatchObject({ ok: true, created: true });
  });

  it('REQ-737: a response at the callback of the other protocol is refused before the provider reads it', async () => {
    const saml = setup({ saml: true });
    expect(await finish(saml, 'oidc')).toMatchObject({ ok: false, reason: 'failed' });
    expect(saml.finishes()).toBe(0);
    const oidc = setup({});
    expect(await finish(oidc, 'saml')).toMatchObject({ ok: false, reason: 'failed' });
    expect(oidc.finishes()).toBe(0);
    expect([...saml.writes, ...oidc.writes]).toEqual([]);
  });

  it('REQ-737: an api without SAML wired treats a SAML org as not set up', async () => {
    const t = setup({ saml: 'unwired' });
    expect(await t.service.start('a@acme.test')).toMatchObject({
      ok: false,
      reason: 'not_configured',
    });
    expect(await finish(t, 'saml')).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('REQ-737: an assertion without a second factor names the authentication context', async () => {
    const t = setup({ saml: true, accountMfa: false });
    expect(await finish(t, 'saml')).toMatchObject({
      ok: false,
      reason: 'mfa_required',
      detail: 'the assertion shows no second factor (authentication context)',
    });
  });
});

describe('org SSO under a policy tightened during the exchange (REQ-436)', () => {
  const NOW = 1_800_000_000_000;
  const flow = { ...FLOW, maxAgeSeconds: 7_200 };
  const policy = {
    before: { idleSeconds: 1_800, absoluteSeconds: 7_200 },
    after: { idleSeconds: 1_800, absoluteSeconds: 3_600 },
  };
  const finish = (t: ReturnType<typeof setup>, protocol: 'oidc' | 'saml') =>
    t.service.finish({
      protocol,
      callbackQuery: 'code=x&state=s',
      started: { orgId: 'org_acme', flow },
      userAgent: null,
    });

  it.each(['oidc', 'saml'] as const)(
    'REQ-436: org SSO refuses a provider sign-in older than the policy read after the exchange (%s)',
    async (protocol) => {
      const t = setup({
        policy,
        authAgeSeconds: 5_400,
        now: NOW,
        ...(protocol === 'saml' ? { saml: true as const } : {}),
      });
      expect(await finish(t, protocol)).toMatchObject({ ok: false, reason: 'failed' });
      expect(t.writes).toEqual([]);
    },
  );

  it('REQ-436: org SSO issues the session with the limits read after the exchange', async () => {
    const t = setup({ policy, authAgeSeconds: 600, now: NOW });
    expect(await finish(t, 'oidc')).toMatchObject({ ok: true });
    expect(t.expiries).toEqual([new Date(NOW + 3_600_000)]);
  });
});
