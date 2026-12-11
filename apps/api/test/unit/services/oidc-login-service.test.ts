import * as oidc from 'openid-client';
import { describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { createOidcController } from '../../../src/controllers/oidc-controller.js';
import { createOidcProvider } from '../../../src/lib/oidc-client.js';
import { flowCookie, flowFrom } from '../../../src/lib/oidc-flow.js';
import { DEFAULT_SESSION_LIFETIMES } from '../../../src/services/login-service.js';
import { createOidcLoginService } from '../../../src/services/oidc-login-service.js';

vi.mock(import('openid-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  discovery: vi.fn(),
  authorizationCodeGrant: vi.fn(),
}));

describe('OIDC session policy', () => {
  it('REQ-436: a settings lookup failure redirects the browser and clears the OIDC flow', async () => {
    const begin = vi.fn();
    const failure = new Error('connection terminated');
    const log = pino({ level: 'silent' });
    for (const lifetimesFor of [
      () => Promise.reject(failure),
      () => {
        throw failure;
      },
    ]) {
      const service = createOidcLoginService({
        provider: { begin, finish: vi.fn() },
        lifetimes: DEFAULT_SESSION_LIFETIMES,
        lifetimesFor,
        uow: { transaction: () => Promise.reject(new Error('unexpected transaction')) },
      });
      await expect(createOidcController(service).start(log)).resolves.toMatchObject({
        status: 302,
        headers: {
          location: '/console/#/sign-in?error=sso_unavailable',
          'set-cookie': ['__Host-relay_oidc=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax'],
        },
      });
    }
    expect(begin).not.toHaveBeenCalled();
  });

  it('REQ-436: a callback on another replica enforces the freshness limit sent to the provider', async () => {
    const issuer = new URL('https://idp.example.test');
    const settings = {
      issuer,
      clientId: 'relay',
      clientSecret: 'secret',
      redirectUrl: new URL('https://relay.example.test/auth/oidc/callback'),
      allowInsecure: false,
      timeoutMs: 1_000,
      mfa: 'amr' as const,
    };
    vi.mocked(oidc.discovery).mockResolvedValue(
      new oidc.Configuration(
        { issuer: issuer.href, authorization_endpoint: new URL('/authorize', issuer).href },
        settings.clientId,
      ),
    );
    const grant = vi.mocked(oidc.authorizationCodeGrant);
    grant.mockClear().mockRejectedValue(new Error('provider rejected the callback'));
    const started = await createOidcProvider(settings).begin(3_600);
    const now = 1_800_000_000_000;
    const fromCookie = flowFrom(flowCookie(started.flow, now).split(';')[0], now);
    if (fromCookie === null) throw new Error('Expected a flow cookie');
    expect(started.url.searchParams.get('max_age')).toBe('3600');
    const nonce = started.url.searchParams.get('nonce');
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await expect(
      createOidcProvider(settings).finish('code=example', fromCookie, 7_200),
    ).rejects.toThrow('OIDC callback refused');
    expect(grant.mock.lastCall?.[2]).toMatchObject({ maxAge: 3_600, expectedNonce: nonce });
    await expect(
      createOidcProvider(settings).finish(
        'code=example',
        { ...fromCookie, maxAgeSeconds: 7_200 },
        7_200,
      ),
    ).rejects.toThrow('OIDC callback refused');
    expect(grant.mock.lastCall?.[2]?.expectedNonce).not.toBe(nonce);
  });

  it.each([undefined, 10_800])(
    'REQ-436: OIDC sends the override or the lifetime at start and checks the stricter at callback (%s)',
    async (override) => {
      const issuer = new URL('https://idp.example.test');
      const settings = {
        issuer,
        clientId: 'relay',
        clientSecret: 'secret',
        redirectUrl: new URL('https://relay.example.test/auth/oidc/callback'),
        allowInsecure: false,
        timeoutMs: 1_000,
        mfa: 'amr' as const,
      };
      vi.mocked(oidc.discovery).mockResolvedValue(
        new oidc.Configuration(
          { issuer: issuer.href, authorization_endpoint: new URL('/authorize', issuer).href },
          settings.clientId,
        ),
      );
      const grant = vi.mocked(oidc.authorizationCodeGrant);
      grant.mockClear().mockRejectedValue(new Error('provider rejected the callback'));
      let absoluteSeconds = 7_200;
      const service = createOidcLoginService({
        provider: createOidcProvider({
          ...settings,
          ...(override === undefined ? {} : { maxAgeSeconds: override }),
        }),
        lifetimes: DEFAULT_SESSION_LIFETIMES,
        lifetimesFor: () => Promise.resolve({ ...DEFAULT_SESSION_LIFETIMES, absoluteSeconds }),
        uow: { transaction: () => Promise.reject(new Error('unexpected transaction')) },
        sampler: { take: () => ({ write: false, skipped: 0 }) },
      });
      const started = await service.start();
      expect(started.ok).toBe(true);
      if (!started.ok) throw new Error(started.detail);
      expect(started.url.searchParams.get('max_age')).toBe(String(override ?? 7_200));

      absoluteSeconds = 3_600;
      await service.finish({ callbackQuery: 'code=example', flow: started.flow, userAgent: null });
      // The lowered lifetime applies at the callback even when the override is set.
      expect(grant.mock.lastCall?.[2]).toMatchObject({ maxAge: 3_600 });
    },
  );

  describe('a policy tightened during the token exchange', () => {
    const NOW = 1_800_000_000_000;
    const user = {
      id: 'usr_fresh',
      email: 'pat@example.test',
      displayName: null,
      disabledAt: null,
    };
    const flow = {
      state: 's'.repeat(43),
      nonceSeed: 'n'.repeat(43),
      codeVerifier: 'v'.repeat(43),
      maxAgeSeconds: 7_200,
    };
    const unused = (): Promise<never> => Promise.reject(new Error('not used by this test'));

    function setup(authAgeSeconds: number, override?: number) {
      let absoluteSeconds = 7_200;
      const created: Date[] = [];
      const service = createOidcLoginService({
        provider: {
          begin: unused,
          // As the OIDC adapter does with RELAY_OIDC_MAX_AGE_SECONDS set.
          ...(override === undefined
            ? {}
            : {
                freshnessSeconds: (f: { maxAgeSeconds: number }, lifetime: number) =>
                  Math.min(f.maxAgeSeconds, override, lifetime),
              }),
          // The admin lowers the lifetime while the provider is answering.
          finish: () => {
            absoluteSeconds = 3_600;
            return Promise.resolve({
              issuer: 'https://idp.example.test',
              subject: 'sub-fresh',
              email: user.email,
              emailVerified: true,
              name: null,
              mfa: true,
              hostedDomain: null,
              groups: [],
              authTimeMs: NOW - authAgeSeconds * 1_000,
            });
          },
        },
        lifetimes: DEFAULT_SESSION_LIFETIMES,
        lifetimesFor: () => Promise.resolve({ idleSeconds: 1_800, absoluteSeconds }),
        now: () => NOW,
        sampler: { take: () => ({ write: false, skipped: 0 }) },
        uow: {
          transaction: (fn) =>
            fn({
              users: {
                findByIdentity: () => Promise.resolve(user),
                findLoginCandidate: unused,
                acceptTotpStep: unused,
                get: unused,
                hasTotp: unused,
                findByEmail: unused,
                linkIdentity: unused,
                createLocal: unused,
                createSsoOnly: unused,
                totpSecrets: unused,
                storeTotp: unused,
              },
              access: { accessOf: () => Promise.resolve(null), syncRole: unused },
              sessions: {
                create: (s) => {
                  created.push(s.expiresAt);
                  return Promise.resolve({
                    id: s.id,
                    userId: s.userId,
                    method: s.method,
                    createdAt: new Date(NOW),
                    lastSeenAt: new Date(NOW),
                    expiresAt: s.expiresAt,
                  });
                },
                findActive: unused,
                touch: unused,
                deleteByToken: unused,
              },
              audit: { append: () => Promise.resolve() },
              orgSso: { enforcedOrgFor: () => Promise.resolve(null) },
            }),
        },
      });
      return { service, created };
    }

    it('REQ-436: refuses a provider sign-in older than the policy read after the exchange', async () => {
      const { service, created } = setup(5_400);
      await expect(
        service.finish({ callbackQuery: 'code=x', flow, userAgent: null }),
      ).resolves.toMatchObject({ ok: false, reason: 'failed' });
      expect(created).toEqual([]);
    });

    it('REQ-436: issues the session with the limits read after the exchange', async () => {
      const { service, created } = setup(600);
      await expect(
        service.finish({ callbackQuery: 'code=x', flow, userAgent: null }),
      ).resolves.toMatchObject({ ok: true });
      expect(created).toEqual([new Date(NOW + 3_600_000)]);
    });

    it('REQ-436: a lowered lifetime governs the re-check even with an OIDC freshness override', async () => {
      const { service, created } = setup(5_400, 10_800);
      await expect(
        service.finish({ callbackQuery: 'code=x', flow, userAgent: null }),
      ).resolves.toMatchObject({ ok: false, reason: 'failed' });
      expect(created).toEqual([]);
    });
  });

  it.each([
    [undefined, 3_600],
    [10_800, 3_600],
  ])(
    'REQ-436: the OIDC adapter checks freshness against the stricter of max_age and the policy (%s)',
    (override, expected) => {
      const provider = createOidcProvider({
        issuer: new URL('https://idp.example.test'),
        clientId: 'relay',
        clientSecret: 'secret',
        redirectUrl: new URL('https://relay.example.test/auth/oidc/callback'),
        allowInsecure: false,
        timeoutMs: 1_000,
        mfa: 'amr',
        ...(override === undefined ? {} : { maxAgeSeconds: override }),
      });
      const flow = {
        state: 's'.repeat(43),
        nonceSeed: 'n'.repeat(43),
        codeVerifier: 'v'.repeat(43),
        maxAgeSeconds: override ?? 14_400,
      };
      expect(provider.freshnessSeconds?.(flow, 3_600)).toBe(expected);
      // A flow bound to less than the policy keeps its own limit.
      expect(provider.freshnessSeconds?.({ ...flow, maxAgeSeconds: 600 }, 3_600)).toBe(600);
    },
  );
});

describe('install-wide OIDC under org SSO enforcement (REQ-736 part three)', () => {
  const unused = (): Promise<never> => Promise.reject(new Error('not used by this test'));
  const user = { id: 'usr_ent', email: 'Ent@Acme.test', displayName: null, disabledAt: null };
  const flow = {
    state: 's'.repeat(43),
    nonceSeed: 'n'.repeat(43),
    codeVerifier: 'v'.repeat(43),
    maxAgeSeconds: 3_600,
  };
  function serviceWith(enforcement: boolean, enforcedFor: string | null) {
    const asked: string[] = [];
    const service = createOidcLoginService({
      provider: {
        begin: unused,
        finish: () =>
          Promise.resolve({
            issuer: 'https://idp.example.test',
            subject: 'sub-ent',
            email: 'ent@acme.test',
            emailVerified: true,
            name: null,
            mfa: true,
            hostedDomain: null,
            groups: [],
            authTimeMs: Date.now(),
          }),
      },
      lifetimes: DEFAULT_SESSION_LIFETIMES,
      orgSsoEnforcement: () => enforcement,
      sampler: { take: () => ({ write: false, skipped: 0 }) },
      uow: {
        transaction: (fn) =>
          fn({
            users: {
              findByIdentity: () => Promise.resolve(user),
              findLoginCandidate: unused,
              acceptTotpStep: unused,
              get: unused,
              hasTotp: unused,
              findByEmail: unused,
              linkIdentity: unused,
              createLocal: unused,
              createSsoOnly: unused,
              totpSecrets: unused,
              storeTotp: unused,
            },
            access: { accessOf: () => Promise.resolve(null), syncRole: unused },
            sessions: {
              create: () => Promise.reject(new Error('signed in')),
              findActive: unused,
              touch: unused,
              deleteByToken: unused,
            },
            audit: { append: () => Promise.resolve() },
            orgSso: {
              enforcedOrgFor: (email) => {
                asked.push(email);
                return Promise.resolve(enforcedFor);
              },
            },
          }),
      },
    });
    return { service, asked };
  }

  it('REQ-736: a user whose org enforces its own provider is sent back with sso_required', async () => {
    const { service, asked } = serviceWith(true, 'org_acme');
    const now = Date.now();
    const cookie = flowCookie(flow, now).split(';')[0];
    const res = await createOidcController(service).callback(
      'code=x&state=s',
      cookie,
      null,
      pino({ level: 'silent' }),
    );
    expect(res.headers?.location).toBe('/console/#/sign-in?error=sso_required');
    expect(asked).toEqual(['ent@acme.test']);
  });

  it('REQ-736: with enforcement off for the install the org is not asked', async () => {
    const { service, asked } = serviceWith(false, 'org_acme');
    await expect(
      service.finish({ callbackQuery: 'code=x', flow, userAgent: null }),
    ).rejects.toThrow('signed in');
    expect(asked).toEqual([]);
  });
});
