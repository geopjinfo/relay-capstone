import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { createOrgSsoLoginController } from '../../../src/controllers/org-sso-login-controller.js';
import type { OrgSsoLoginService } from '../../../src/services/org-sso-login-service.js';

const FLOW = {
  state: 's'.repeat(43),
  nonceSeed: 'n'.repeat(43),
  codeVerifier: 'v'.repeat(43),
  maxAgeSeconds: 60,
};
const log = pino({ level: 'silent' });

function controller(now: () => number) {
  let starts = 0;
  const service: OrgSsoLoginService = {
    start: () => {
      starts += 1;
      return Promise.resolve({
        ok: true,
        url: new URL('https://idp.acme.test/a'),
        orgId: 'org_a',
        flow: FLOW,
        protocol: 'oidc',
      });
    },
    finish: () => Promise.reject(new Error('not used')),
  };
  return {
    c: createOrgSsoLoginController(
      service,
      { logout: () => Promise.reject(new Error('no prior session here')) },
      now,
    ),
    starts: () => starts,
  };
}

describe('org SSO sign-in starts (REQ-736)', () => {
  it('REQ-736: an IPv6 /64 shares one limit of 20 starts a minute', async () => {
    let now = 1_000;
    const t = controller(() => now);
    for (let i = 1; i <= 20; i += 1) {
      const res = await t.c.start('a@acme.test', `2001:db8:0:1::${i.toString(16)}`, log);
      expect(res.headers?.location).toBe('https://idp.acme.test/a');
    }
    const over = await t.c.start('a@acme.test', '2001:db8:0:1:ffff::9', log);
    expect(over.headers?.location).toBe('/console/#/sign-in?error=sso_unavailable');
    expect(t.starts()).toBe(20);
    // Another /64 has its own count, and the window ends after a minute.
    expect((await t.c.start('a@acme.test', '2001:db8:0:2::1', log)).headers?.location).toBe(
      'https://idp.acme.test/a',
    );
    now += 60_001;
    expect((await t.c.start('a@acme.test', '2001:db8:0:1::1', log)).headers?.location).toBe(
      'https://idp.acme.test/a',
    );
  });
});
