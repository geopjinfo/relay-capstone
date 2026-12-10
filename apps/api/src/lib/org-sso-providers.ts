import { createHash } from 'node:crypto';
import type * as oidc from 'openid-client';
import { createOidcProvider, OidcUnavailableError, type OidcProvider } from './oidc-client.js';

/** What an org's provider needs (REQ-736 part two), its secret already opened. */
export interface OrgProviderSettings {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

export type OrgProviderFactory = (settings: OrgProviderSettings) => OidcProvider;

// Enough for every org that signs in within a few minutes; the oldest is dropped first.
const CACHED = 200;
// A provider that didn't answer isn't asked again for this long, so anonymous starts can't keep
// the api waiting on a slow host an org owner named.
const FAILED_FOR_MS = 30_000;

/**
 * Fails fast for a while after the provider couldn't be reached, and sends the browser only to
 * the issuer's own origin: the org owner wrote the discovery document, so its authorization
 * endpoint could otherwise be any URL (an open redirect through the start route).
 */
export function guardOrgProvider(
  provider: OidcProvider,
  issuer: URL,
  now: () => number,
): OidcProvider {
  let failedUntil = 0;
  const guard = async <T>(call: () => Promise<T>): Promise<T> => {
    if (now() < failedUntil) throw new OidcUnavailableError('provider failed recently');
    try {
      return await call();
    } catch (err) {
      if (err instanceof OidcUnavailableError) failedUntil = now() + FAILED_FOR_MS;
      throw err;
    }
  };
  return {
    begin: (seconds) =>
      guard(async () => {
        const started = await provider.begin(seconds);
        if (started.url.origin !== issuer.origin) {
          throw new OidcUnavailableError("authorization endpoint is not on the issuer's origin");
        }
        return started;
      }),
    finish: (query, flow, seconds) => guard(() => provider.finish(query, flow, seconds)),
  };
}

/**
 * Providers for orgs' own IdPs, each kept so its discovery and keys are fetched once, not per
 * sign-in. The key covers the secret, so a rotated secret or changed issuer gets a new one.
 * Every request goes through `fetch` (the SSRF guard): the org owner chose the URL.
 */
export function createOrgProviderFactory(opts: {
  readonly redirectUrl: URL;
  readonly timeoutMs: number;
  readonly fetch: oidc.CustomFetch;
  /** A loopback test provider over plain http; never set in production. */
  readonly allowInsecure?: boolean;
  readonly now?: () => number;
}): OrgProviderFactory {
  const now = opts.now ?? Date.now;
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
    const issuer = new URL(s.issuer);
    const provider = guardOrgProvider(
      createOidcProvider({
        issuer,
        clientId: s.clientId,
        clientSecret: s.clientSecret,
        redirectUrl: opts.redirectUrl,
        allowInsecure: opts.allowInsecure ?? false,
        timeoutMs: opts.timeoutMs,
        mfa: 'amr',
        fetch: opts.fetch,
      }),
      issuer,
      now,
    );
    cache.set(key, provider);
    if (cache.size > CACHED) {
      const oldest = cache.keys().next();
      if (oldest.done !== true) cache.delete(oldest.value);
    }
    return provider;
  };
}
