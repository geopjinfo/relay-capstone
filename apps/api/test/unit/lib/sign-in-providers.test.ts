import { calculatePKCECodeChallenge } from 'openid-client';
import { describe, expect, it } from 'vitest';
import { OidcRejectedError } from '../../../src/lib/oidc-client.js';
import { githubClient } from '../../../src/adapters/sign-in-clients.js';
import {
  newFlow,
  PROVIDER_FLOW_SECONDS,
  providerFlowCookie,
  providerFlowFrom,
  s256,
} from '../../../src/lib/sign-in-providers.js';

const NOW = Date.parse('2026-12-10T06:00:00Z');
const INVITE = `rly_inv_${'a'.repeat(43)}`;
const header = (setCookie: string) => setCookie.split(';')[0] ?? '';

describe('provider sign-in flow (REQ-722, D-2134)', () => {
  it('REQ-722: the flow cookie is __Host-, HttpOnly, Lax and carries the intent and invite', () => {
    const flow = newFlow('github', 'signup', INVITE, 43_200);
    const cookie = providerFlowCookie(flow, NOW);
    expect(cookie).toMatch(/^__Host-relay_provider=/);
    expect(cookie).toContain('; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax');
    expect(cookie).not.toContain('Domain');
    expect(providerFlowFrom(header(cookie), NOW + 1_000)).toEqual(flow);
  });

  it('REQ-722: a late or malformed flow is no flow at all', () => {
    const cookie = header(providerFlowCookie(newFlow('google', 'signin', null, 600), NOW));
    expect(providerFlowFrom(cookie, NOW + (PROVIDER_FLOW_SECONDS + 1) * 1_000)).toBeNull();
    expect(providerFlowFrom(cookie.replace('google', 'gitlab'), NOW)).toBeNull();
    expect(providerFlowFrom(cookie.replace('.signin.', '.link.x.'), NOW)).toBeNull();
    expect(providerFlowFrom(undefined, NOW)).toBeNull();
  });

  it('REQ-722: the PKCE challenge is S256, as openid-client computes it', async () => {
    const verifier = newFlow('github', 'signin', null, 600).codeVerifier;
    expect(s256(verifier)).toBe(await calculatePKCECodeChallenge(verifier));
  });

  it('REQ-722: GitHub sends the flow state and challenge, and refuses a callback with another state', async () => {
    const client = githubClient({
      clientId: 'Ov23li',
      clientSecret: 'secret',
      redirectUrl: 'https://relay.example.com/auth/github/callback',
      timeoutMs: 1_000,
    });
    const flow = newFlow('github', 'signin', null, 600);
    const url = await client.begin(flow);
    expect(url.searchParams.get('state')).toBe(flow.state);
    expect(url.searchParams.get('code_challenge')).toBe(s256(flow.codeVerifier));
    await expect(client.finish('code=abc&state=forged', flow)).rejects.toBeInstanceOf(
      OidcRejectedError,
    );
    await expect(
      client.finish(`error=access_denied&state=${flow.state}`, flow),
    ).rejects.toBeInstanceOf(OidcRejectedError);
  });
});
