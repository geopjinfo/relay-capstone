import type { RelayAuth } from '../services/ports.js';

export interface RelayAuthClientOptions {
  /** Relay's api base URL, e.g. http://api:8080. */
  readonly baseUrl: string;
  readonly timeoutMs: number;
  /** Told why Relay couldn't answer; the caller only sees a 503. */
  readonly onUnavailable: (reason: string) => void;
}

/**
 * Asks Relay whether a bearer token may read workflows, by making that read. TrustDesk never
 * sees Relay's key table, so Relay stays the only place a token is judged (REQ-541).
 */
export function createRelayAuthClient(options: RelayAuthClientOptions): RelayAuth {
  // One row is enough to prove the read is allowed; the unpaged v1 list would read them all.
  const url = new URL(
    'workflows?limit=1',
    options.baseUrl.endsWith('/') ? options.baseUrl : `${options.baseUrl}/`,
  );
  return {
    async check(token) {
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(options.timeoutMs),
          redirect: 'error',
        });
      } catch (err) {
        const name = err instanceof Error ? err.name : 'Error';
        options.onUnavailable(
          name === 'TimeoutError'
            ? 'timeout'
            : `request failed: ${err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err)}`,
        );
        return 'unavailable';
      }
      // Only the status matters; drain the body so the connection is reused.
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 401 || res.status === 403) return 'denied';
      if (res.ok) return 'allowed';
      options.onUnavailable(`relay answered ${String(res.status)}`);
      return 'unavailable';
    },
  };
}
