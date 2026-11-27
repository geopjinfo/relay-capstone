import { UpstreamError } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';

/** Turns a client failure into the step's failed result; anything that isn't an UpstreamError is a bug and rethrows. */
export function upstreamFailure(err: unknown): Extract<StepResult, { kind: 'failed' }> {
  if (err instanceof UpstreamError) {
    const error = {
      code: err.code,
      message: err.message,
      ...(err.status === undefined ? {} : { status: err.status }),
      ...(err.body === undefined ? {} : { body: err.body }),
    };
    return { kind: 'failed', class: err.class, error };
  }
  throw err;
}
