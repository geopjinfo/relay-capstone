import { fetchText, type ExchangeOptions } from '@relay/clients';
import { UpstreamError } from '@relay/engine';
import { OPENAPI_IMPORT_LIMITS } from '@relay/openapi-import';
import type { SpecFetcher } from './services/integration-service.js';
import { shutdownSignal } from './shutdown-signal.js';

/** How long one spec fetch may take, connect to last byte. */
export const SPEC_FETCH_TIMEOUT_MS = 15_000;

const ACCEPT =
  'application/json, application/yaml, application/x-yaml, text/yaml, text/plain;q=0.9, */*;q=0.1';

/**
 * Fetches a spec URL for REQ-493 part three: one GET through `dispatcher` (the SSRF guard in
 * production), no redirects, the importer's 16 MB cap on the body. Messages name the status or
 * the failure class, never the URL, so a signed link's token stays out of answers and logs.
 */
export function createSpecFetcher(
  // Required: without one, undici's global dispatcher would fetch with no SSRF check at all.
  dispatcher: NonNullable<ExchangeOptions['dispatcher']>,
  timeoutMs = SPEC_FETCH_TIMEOUT_MS,
): SpecFetcher {
  return async (url) => {
    try {
      const res = await fetchText(url, ACCEPT, {
        timeoutMs,
        maxResponseBytes: OPENAPI_IMPORT_LIMITS.maxBytes,
        signal: shutdownSignal,
        dispatcher,
      });
      if (res.status >= 300 && res.status < 400)
        return {
          ok: false,
          code: 'fetch_redirected',
          message: `the spec URL answered ${String(res.status)}, a redirect; redirects are not followed, so give the URL it points to`,
        };
      if (res.status < 200 || res.status >= 300)
        return {
          ok: false,
          code: 'fetch_failed',
          message: `the spec URL answered ${String(res.status)}`,
        };
      if (res.tooLarge || res.text === null)
        return {
          ok: false,
          code: 'too_large',
          message: `the spec at that URL is over ${String(Math.round(OPENAPI_IMPORT_LIMITS.maxBytes / 1_048_576))} MB`,
        };
      return { ok: true, text: res.text };
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      switch (err.code) {
        case 'destination_blocked':
          return {
            ok: false,
            code: 'destination_blocked',
            message: 'the spec URL resolves to an address the api may not reach',
          };
        case 'upstream_timeout':
          return {
            ok: false,
            code: 'fetch_timeout',
            message: `the spec URL did not answer within ${String(timeoutMs / 1000)} s`,
          };
        case 'invalid_request':
        case 'response_too_large':
        case 'upstream_http':
        case 'upstream_invalid_response':
        case 'upstream_network':
          return { ok: false, code: 'fetch_failed', message: 'the spec URL could not be reached' };
      }
    }
  };
}
