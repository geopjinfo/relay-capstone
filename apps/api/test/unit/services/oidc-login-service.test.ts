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
    'REQ-436: OIDC uses the effective lifetime at start and callback unless overridden (%s)',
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
      expect(grant.mock.lastCall?.[2]).toMatchObject({ maxAge: override ?? 3_600 });
    },
  );
});
