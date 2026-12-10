import { createHash } from 'node:crypto';
import type * as oidc from 'openid-client';
import { createOidcProvider, type OidcProvider } from './oidc-client.js';

/** What an org's provider needs (REQ-736 part two), its secret already opened. */
export interface OrgProviderSettings {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

export type OrgProviderFactory = (settings: OrgProviderSettings) => OidcProvider;

// Enough for every org that signs in within a few minutes; the oldest is dropped first.
const CACHED = 200;

/**
 * Providers for orgs' own IdPs, each kept so its discovery and keys are fetched once, not per
 * sign-in. The key covers the secret, so a rotated secret or changed issuer gets a new one.
 * Every request goes through `fetch` (the SSRF guard): the org owner chose the URL.
 */
export function createOrgProviderFactory(opts: {
  readonly redirectUrl: URL;
  readonly timeoutMs: number;
  readonly fetch: oidc.CustomFetch;
}): OrgProviderFactory {
  const cache = new Map<string, OidcProvider>();
  return (s) => {
    const key = createHash('sha256')
      .update(JSON.stringify([s.issuer, s.clientId, s.clientSecret]))
      .digest('base64url');
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const provider = createOidcProvider({
      issuer: new URL(s.issuer),
      clientId: s.clientId,
      clientSecret: s.clientSecret,
      redirectUrl: opts.redirectUrl,
      allowInsecure: false,
      timeoutMs: opts.timeoutMs,
      mfa: 'amr',
      fetch: opts.fetch,
    });
    cache.set(key, provider);
    if (cache.size > CACHED) {
      const oldest = cache.keys().next();
      if (oldest.done !== true) cache.delete(oldest.value);
    }
    return provider;
  };
}
