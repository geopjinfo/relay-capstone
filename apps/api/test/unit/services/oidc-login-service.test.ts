import * as oidc from 'openid-client';
import { describe, expect, it, vi } from 'vitest';
import { createOidcProvider } from '../../../src/lib/oidc-client.js';
import { DEFAULT_SESSION_LIFETIMES } from '../../../src/services/login-service.js';
import { createOidcLoginService } from '../../../src/services/oidc-login-service.js';

vi.mock(import('openid-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  discovery: vi.fn(),
  authorizationCodeGrant: vi.fn(),
}));

describe('OIDC session policy', () => {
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
