/** Every failure TrustDesk answers with, as `{error: {code, message}}`. */
export const TRUSTDESK_ERRORS = {
  unauthorized: 401,
  ticket_not_found: 404,
  // Relay couldn't be asked whether the token is valid; the caller may retry.
  auth_unavailable: 503,
} as const;

export type TrustdeskErrorCode = keyof typeof TRUSTDESK_ERRORS;

export class TrustdeskError extends Error {
  readonly status: number;
  constructor(
    readonly code: TrustdeskErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TrustdeskError';
    this.status = TRUSTDESK_ERRORS[code];
  }
}
