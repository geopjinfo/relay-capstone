import type { StepRecord } from '@relay/db';
import type { StepRetryPolicy } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { explainAttempts } from '../../../src/services/step-retry-service.js';

const WORKER: StepRetryPolicy = {
  source: 'worker',
  version: null,
  max_attempts: 4,
  base_ms: 1_000,
  cap_ms: 3_000,
  retry_on: null,
};
const NODE: StepRetryPolicy = {
  ...WORKER,
  source: 'node',
  version: 2,
  max_attempts: 5,
  retry_on: ['upstream_timeout'],
};

function step(over: Partial<StepRecord>): StepRecord {
  return {
    id: 1,
    runId: 'run_1',
    stepSeq: 2,
    nodeId: 'send',
    nodeType: 'http_request',
    status: 'succeeded',
    attempt: 1,
    nextAttemptAt: null,
    resolvedInput: null,
    output: null,
    error: null,
    attempts: null,
    tokensPrompt: null,
    tokensCompletion: null,
    idempotencyKey: 'run_1:2',
    resumeAt: null,
    startedAt: new Date('2026-12-08T10:00:00Z'),
    finishedAt: null,
    durationMs: null,
    ...over,
  };
}

const failedWith = (attempt: number, error: unknown, policy = WORKER) =>
  explainAttempts(step({ status: 'failed', attempt, error }), policy).at(-1);

describe('explainAttempts (REQ-386)', () => {
  it('REQ-386: every attempt before the current one was retried after its capped, jittered wait', () => {
    const rows = explainAttempts(step({ status: 'succeeded', attempt: 4 }), WORKER);
    expect(rows.map((r) => [r.attempt, r.outcome, r.class, r.backoff_ms])).toEqual([
      // base 1 s, doubling, capped at 3 s; equal jitter waits between half and all of it.
      [1, 'retried', 'transient', { min: 500, max: 999 }],
      [2, 'retried', 'transient', { min: 1_000, max: 1_999 }],
      [3, 'retried', 'transient', { min: 1_500, max: 2_999 }],
      [4, 'succeeded', null, null],
    ]);
  });

  it('REQ-386: a step waiting to retry shows its last error and the wait it is in', () => {
    const rows = explainAttempts(
      step({
        status: 'retry_wait',
        attempt: 2,
        error: { code: 'upstream_http', message: 'x', status: 503 },
        nextAttemptAt: new Date(),
      }),
      WORKER,
    );
    expect(rows.at(-1)).toEqual({
      attempt: 2,
      outcome: 'retried',
      error_code: 'upstream_http',
      status: 503,
      class: 'transient',
      reason: 'transient',
      backoff_ms: { min: 1_000, max: 1_999 },
    });
    // Only the newest error is stored, so an earlier attempt's code is unknown rather than guessed.
    expect(rows[0]).toMatchObject({ attempt: 1, error_code: null });
  });

  it('REQ-386: a failed step names why it stopped, in the order the worker decides', () => {
    expect(failedWith(1, { code: 'code_error', message: 'x' })).toMatchObject({
      outcome: 'failed',
      class: 'permanent',
      reason: 'permanent_code',
    });
    expect(failedWith(1, { code: 'upstream_http', message: 'x', status: 404 })).toMatchObject({
      class: 'permanent',
      reason: 'permanent_status',
      status: 404,
    });
    expect(failedWith(1, { code: 'upstream_http', message: 'x', status: 503 }, NODE)).toMatchObject(
      { class: null, reason: 'not_in_retry_on' },
    );
    expect(failedWith(4, { code: 'upstream_timeout', message: 'x' })).toMatchObject({
      class: null,
      reason: 'attempts_exhausted',
      error_code: 'upstream_timeout',
    });
    // A transient code that stopped with attempts left: the step itself judged it permanent.
    expect(failedWith(1, { code: 'upstream_network', message: 'x' })).toMatchObject({
      class: 'permanent',
      reason: 'not_retryable_here',
    });
  });

  it('REQ-386: a permanent code is permanent even when the node policy lists nothing', () => {
    expect(failedWith(1, { code: 'invalid_url', message: 'x' }, NODE)).toMatchObject({
      reason: 'permanent_code',
    });
  });

  it('REQ-386: open and cancelled steps get no class, and a malformed error reads as unknown', () => {
    expect(explainAttempts(step({ status: 'dispatching', attempt: 2 }), WORKER).at(-1)).toEqual({
      attempt: 2,
      outcome: 'in_progress',
      error_code: null,
      status: null,
      class: null,
      reason: null,
      backoff_ms: null,
    });
    expect(explainAttempts(step({ status: 'cancelled' }), WORKER)[0]?.outcome).toBe('stopped');
    expect(failedWith(1, 'boom')).toMatchObject({ error_code: null, reason: 'not_retryable_here' });
  });

  it('REQ-386: a step failed by a cancel during its checkpoint is stopped, not a retry decision', () => {
    const rows = explainAttempts(
      step({ status: 'failed', attempt: 1, error: { code: 'upstream_timeout', message: 'x' } }),
      WORKER,
      true,
    );
    expect(rows).toEqual([
      {
        attempt: 1,
        outcome: 'stopped',
        error_code: 'upstream_timeout',
        status: null,
        class: null,
        reason: null,
        backoff_ms: null,
      },
    ]);
  });
});
