import { UpstreamError, type OutboundResponse } from '../ports/side-effect-client.js';
import type { HttpCallRecord, StepErrorCode, StepResult } from '../types.js';
import { upstreamFailure } from './upstream-failure.js';

/** The record of a send that got a 2xx back; errorCode is set when the node still fails on it. */
export function sentRecord(response: OutboundResponse, errorCode?: StepErrorCode): HttpCallRecord {
  return {
    kind: 'http_call',
    status: response.status,
    replayed: response.replayed,
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

/**
 * A failed send as the step's result, with its record; anything not an UpstreamError rethrows.
 * A request refused before sending (invalid_request, or destination_blocked by the SSRF guard)
 * gets no record, since nothing was sent, and nor does a connection that was never made.
 */
export function sendFailure(err: unknown): Extract<StepResult, { kind: 'failed' }> {
  const failed = upstreamFailure(err);
  if (
    !(err instanceof UpstreamError) ||
    err.code === 'invalid_request' ||
    err.code === 'destination_blocked'
  ) {
    return failed;
  }
  if (err.notSent) return { ...failed, notSent: true };
  const record: HttpCallRecord = {
    kind: 'http_call',
    // Null only when no response came back: a timeout or a lost connection.
    status: err.status ?? null,
    // The client reads the replay header only on a 2xx it then couldn't use; otherwise false.
    replayed: err.replayed,
    errorCode: failed.error.code,
  };
  return { ...failed, attempts: [record] };
}

// Answers that say the vendor did nothing: throttled or unavailable before acting.
const REFUSED_UNDONE = new Set([429, 503]);

/**
 * sendFailure for a vendor that keeps no idempotency key (REQ-487, D-1536): only a 429 or 503 is
 * retried. A timeout, a dropped connection or another 5xx may come after the vendor acted, and a
 * retry would post or append a second time, so those fail the step for a person to look at.
 */
export function sendFailureOnce(err: unknown): Extract<StepResult, { kind: 'failed' }> {
  const failed = sendFailure(err);
  // A connection never made posted nothing, so a retry can't post twice.
  if (failed.class !== 'transient' || failed.notSent === true) return failed;
  const status = failed.error.status;
  if (typeof status === 'number' && REFUSED_UNDONE.has(status)) return failed;
  return { ...failed, class: 'permanent' };
}
