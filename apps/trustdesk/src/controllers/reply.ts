import {
  TrustdeskError,
  type TrustdeskErrorCode,
  type TrustdeskErrorStatus,
} from '../domain/errors.js';
import type { AuthService } from '../services/auth-service.js';

export interface ErrorBody {
  readonly error: { readonly code: TrustdeskErrorCode; readonly message: string };
}

export interface ErrorReply {
  readonly status: TrustdeskErrorStatus;
  readonly body: ErrorBody;
}

export type Reply<T> = { readonly status: 200; readonly body: T } | ErrorReply;

// Anything but a TrustdeskError is a bug, so it goes on to the 500 handler.
const refusal = (err: unknown): ErrorReply => {
  if (!(err instanceof TrustdeskError)) throw err;
  return { status: err.status, body: { error: { code: err.code, message: err.message } } };
};

export async function answer<T>(run: () => Promise<T>): Promise<Reply<T>> {
  try {
    return { status: 200, body: await run() };
  } catch (err) {
    return refusal(err);
  }
}

/** Undefined when the caller may go on; the refusal to send otherwise. */
export function authorizer(
  auth: AuthService,
): (authorization: string | undefined) => Promise<ErrorReply | undefined> {
  return async (authorization) => {
    try {
      await auth.require(authorization);
      return undefined;
    } catch (err) {
      return refusal(err);
    }
  };
}
