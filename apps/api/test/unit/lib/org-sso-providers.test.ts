import { describe, expect, it } from 'vitest';
import { OidcUnavailableError, type OidcProvider } from '../../../src/lib/oidc-client.js';
import { guardOrgProvider } from '../../../src/lib/org-sso-providers.js';

const FLOW = { state: 's', nonceSeed: 'n', codeVerifier: 'v', maxAgeSeconds: 60 };
const ISSUER = new URL('https://idp.acme.test/tenant');

function fake(authUrl: string, fails: { count: number }): OidcProvider {
  return {
    begin: () => {
      fails.count -= 1;
      if (fails.count >= 0) return Promise.reject(new OidcUnavailableError('down'));
      return Promise.resolve({ url: new URL(authUrl), flow: FLOW });
    },
    finish: () => Promise.reject(new Error('not used')),
  };
}

describe("an org's provider (REQ-736)", () => {
  it("REQ-736: the browser is sent only to the issuer's own origin", async () => {
    const same = guardOrgProvider(
      fake('https://idp.acme.test/authorize', { count: 0 }),
      ISSUER,
      () => 0,
    );
    expect((await same.begin(60)).url.href).toBe('https://idp.acme.test/authorize');
    for (const elsewhere of ['https://evil.test/authorize', 'http://idp.acme.test/authorize']) {
      const p = guardOrgProvider(fake(elsewhere, { count: 0 }), ISSUER, () => 0);
      await expect(p.begin(60)).rejects.toBeInstanceOf(OidcUnavailableError);
    }
  });

  it('REQ-736: after the provider fails it is not asked again for 30 s', async () => {
    let now = 1_000;
    const fails = { count: 1 };
    const p = guardOrgProvider(fake('https://idp.acme.test/a', fails), ISSUER, () => now);
    await expect(p.begin(60)).rejects.toThrow('down');
    now += 29_000;
    await expect(p.begin(60)).rejects.toThrow('failed recently');
    expect(fails.count).toBe(0);
    now += 2_000;
    expect((await p.begin(60)).url.origin).toBe('https://idp.acme.test');
  });
});
