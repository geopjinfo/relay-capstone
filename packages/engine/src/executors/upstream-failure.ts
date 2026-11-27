import { UpstreamError } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';

/** Turns a client failure into the step's failed result; anything that isn't an UpstreamError is a bug and rethrows. */
export function upstreamFailure(err: unknown): StepResult {
  if (err instanceof UpstreamError) {
    return { kind: 'failed', class: err.class, error: { code: err.code, message: err.message } };
  }
  throw err;
}
