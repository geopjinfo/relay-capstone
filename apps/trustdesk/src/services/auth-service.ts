import { createHash } from 'node:crypto';
import { TrustdeskError } from '../domain/errors.js';
import type { AuthVerdict, RelayAuth } from '../domain/ports.js';

export interface AuthService {
  /** Resolves when the token is allowed; throws `unauthorized` or `auth_unavailable`. */
  require(authorization: string | undefined): Promise<void>;
}

export interface AuthOptions {
  /** How long an allowed token is trusted before Relay is asked again. 0 disables the cache. */
  readonly cacheMs: number;
  readonly maxEntries: number;
  readonly now: () => number;
}

const hash = (token: string): string => createHash('sha256').update(token).digest('hex');

/**
 * Bearer check with a short positive cache, keyed by the token's hash so no token sits in
 * memory as text. Denials aren't cached: a key minted a second ago works at once.
 */
export function createAuthService(relay: RelayAuth, options: AuthOptions): AuthService {
  const allowedUntil = new Map<string, number>();
  const inFlight = new Map<string, Promise<AuthVerdict>>();
  return {
    async require(authorization) {
      // Same rule as Relay's own check: the scheme in any case, one token.
      const token = /^Bearer[ ]+(\S+)[ ]*$/i.exec(authorization ?? '')?.[1];
      if (token === undefined)
        throw new TrustdeskError('unauthorized', 'a bearer token is required');
      const key = hash(token);
      const until = allowedUntil.get(key);
      if (until !== undefined && until > options.now()) return;
      allowedUntil.delete(key);
      // Parallel requests with one uncached token share a single question to Relay.
      let pending = inFlight.get(key);
      if (pending === undefined) {
        pending = relay.check(token).finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      const verdict = await pending;
      if (verdict === 'denied') throw new TrustdeskError('unauthorized', 'token not accepted');
      if (verdict === 'unavailable')
        throw new TrustdeskError('auth_unavailable', 'could not check the token with Relay');
      if (options.cacheMs <= 0) return;
      // Oldest first, so the map stays bounded under many distinct tokens. Every waiter on a
      // shared check lands here; only the first adds the key, so only it may evict.
      if (!allowedUntil.has(key) && allowedUntil.size >= options.maxEntries) {
        const oldest = allowedUntil.keys().next();
        if (oldest.done !== true) allowedUntil.delete(oldest.value);
      }
      allowedUntil.set(key, options.now() + options.cacheMs);
    },
  };
}
