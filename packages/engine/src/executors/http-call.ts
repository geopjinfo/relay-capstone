import type { OutboundResponse } from '../ports/side-effect-client.js';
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

/** A failed send as the step's result, with its record; anything not an UpstreamError rethrows. */
export function sendFailure(err: unknown): Extract<StepResult, { kind: 'failed' }> {
  const failed = upstreamFailure(err);
  const record: HttpCallRecord = {
    kind: 'http_call',
    status: failed.error.status ?? null,
    // A non-2xx carries no replay header the client reads, so a failed send is never a replay.
    replayed: false,
    errorCode: failed.error.code,
  };
  return { ...failed, attempts: [record] };
}
