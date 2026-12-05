import type { UpstreamFailure } from '../services/ports.js';

/** Every failure Prism-lite answers with, as `{error: {code, message}}` (REQ-122). */
export const PRISM_ERRORS = {
  invalid_request: 400,
  invalid_api_key: 401,
  budget_exhausted: 402,
  model_not_allowed: 403,
  // A rate limit is a 429 with Retry-After, which Relay retries with backoff like any
  // provider's rate limit; the other key errors are permanent (D-236).
  rate_limited: 429,
  // The provider refused the request itself (a 4xx): permanent, so Relay does not retry it.
  upstream_rejected: 422,
  upstream_unavailable: 502,
  upstream_rate_limited: 429,
  upstream_timeout: 504,
  deadline_exceeded: 504,
} as const;

export type PrismErrorCode = keyof typeof PRISM_ERRORS;

export class PrismError extends Error {
  readonly status: number;
  constructor(
    readonly code: PrismErrorCode,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'PrismError';
    this.status = PRISM_ERRORS[code];
  }
}

/** A stream that broke after its first event; the caller can no longer fail over (REQ-523). */
export class StreamFailure extends Error {
  override readonly name = 'StreamFailure';
  constructor(
    readonly failure: UpstreamFailure,
    message: string,
  ) {
    super(message);
  }
}
