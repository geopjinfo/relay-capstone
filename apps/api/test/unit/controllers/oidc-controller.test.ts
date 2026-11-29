import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { createOidcController } from '../../../src/controllers/oidc-controller.js';
import type { OidcLoginService } from '../../../src/services/oidc-login-service.js';

const FLOW_CLEARED = '__Host-relay_oidc=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax';

describe('OIDC controller', () => {
  it('REQ-211: a failure the service throws, such as a lost database, still redirects and clears the flow cookie', async () => {
    const lines: string[] = [];
    const log = pino({ level: 'info' }, { write: (l: string) => lines.push(l) });
    const service: OidcLoginService = {
      start: () => Promise.reject(new Error('unused')),
      finish: () => Promise.reject(new Error('connection terminated')),
    };
    const res = await createOidcController(service).callback(
      'code=a&state=b',
      undefined,
      null,
      log,
    );
    expect(res).toEqual({
      status: 302,
      body: null,
      headers: {
        'cache-control': 'no-store',
        location: '/console/#/sign-in?error=sso_unavailable',
        'set-cookie': [FLOW_CLEARED],
      },
    });
    expect(lines.some((l) => l.includes('oidc sign-in failed'))).toBe(true);
  });
});
