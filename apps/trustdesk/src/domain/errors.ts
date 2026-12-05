/** Every failure TrustDesk answers with, as `{error: {code, message}}`. */
export const TRUSTDESK_ERRORS = {
  invalid_request: 400,
  unauthorized: 401,
  // The tool takes only the gated order_action node's credential (REQ-545).
  tool_forbidden: 403,
  ticket_not_found: 404,
  draft_not_found: 404,
  order_not_found: 404,
  // An Idempotency-Key already used for a different request (REQ-544).
  idempotency_key_reused: 409,
  // Relay couldn't be asked whether the token is valid; the caller may retry.
  auth_unavailable: 503,
} as const;

export type TrustdeskErrorCode = keyof typeof TRUSTDESK_ERRORS;

/** The HTTP shell's own answers, in the same shape: no such route, a body over the limit, a bug. */
export const SHELL_ERRORS = { not_found: 404, request_too_large: 413, internal: 500 } as const;

export type ShellErrorCode = keyof typeof SHELL_ERRORS;
export type TrustdeskErrorStatus = (typeof TRUSTDESK_ERRORS)[TrustdeskErrorCode];

export class TrustdeskError extends Error {
  readonly status: TrustdeskErrorStatus;
  constructor(
    readonly code: TrustdeskErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TrustdeskError';
    this.status = TRUSTDESK_ERRORS[code];
  }
}
