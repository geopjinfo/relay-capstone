import type { ApiErrorCode, ErrorDetail } from '@relay/contract';

/** An expected failure a service returns; the controller maps `code` to a status. */
export interface ServiceFailure {
  readonly code: ApiErrorCode;
  readonly message: string;
  readonly details?: readonly ErrorDetail[];
  /** For a 429 or 503 the caller may retry: sent as Retry-After, never in the body. */
  readonly retryAfterSeconds?: number;
}

export type Result<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ServiceFailure };

// The same words as any other internal error, so the reply doesn't say which service failed.
export const INTERNAL_ERROR_MESSAGE = 'Internal error';

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });

export function fail<T = never>(
  code: ApiErrorCode,
  message: string,
  details?: readonly ErrorDetail[],
): Result<T> {
  return {
    ok: false,
    error: details === undefined ? { code, message } : { code, message, details },
  };
}
