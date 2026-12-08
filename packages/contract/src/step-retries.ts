import { z } from 'zod';
import { Timestamp } from './common.js';

export const RETRY_OUTCOMES = ['retried', 'succeeded', 'failed', 'in_progress', 'stopped'] as const;

/** Why an attempt was or wasn't retried, in the order the worker decides (REQ-386). */
export const RETRY_REASONS = [
  'transient',
  'permanent_code',
  'permanent_status',
  'not_in_retry_on',
  'attempts_exhausted',
  'not_retryable_here',
] as const;

export const StepRetryPolicy = z.strictObject({
  source: z
    .enum(['node', 'worker'])
    .describe("node: the step's pinned retry policy version; worker: the worker-wide rule"),
  version: z.int().positive().nullable(),
  max_attempts: z.int().positive().describe('The first attempt included'),
  base_ms: z.int().positive(),
  cap_ms: z.int().positive(),
  retry_on: z
    .array(z.string())
    .nullable()
    .describe('The codes a node policy retries; null retries every transient code'),
});

export const StepRetryAttempt = z.strictObject({
  attempt: z.int().positive(),
  outcome: z.enum(RETRY_OUTCOMES),
  error_code: z
    .string()
    .nullable()
    .describe('Known for the last attempt only; the trace keeps the newest error'),
  status: z.int().nullable().describe('upstream_http only: the status that came back'),
  class: z
    .enum(['transient', 'permanent'])
    .nullable()
    .describe('Null when the stored trace cannot tell, as for a failure the rule would retry'),
  reason: z.enum(RETRY_REASONS).nullable(),
  backoff_ms: z
    .strictObject({ min: z.int().nonnegative(), max: z.int().nonnegative() })
    .nullable()
    .describe('A retried attempt: the range its jittered wait was drawn from'),
});

/**
 * `GET /runs/{runId}/steps/{stepSeq}/retries` (REQ-386, production profile): the policy a step ran
 * under and how each attempt was classified, read from the trace and the policy store.
 */
export const StepRetries = z.strictObject({
  run_id: z.string(),
  step_seq: z.int().positive(),
  node_id: z.string(),
  policy: StepRetryPolicy,
  attempts: z.array(StepRetryAttempt),
  next_attempt_at: Timestamp.nullable(),
});

export type RetryOutcome = (typeof RETRY_OUTCOMES)[number];
export type RetryReason = (typeof RETRY_REASONS)[number];
export type StepRetryPolicy = z.infer<typeof StepRetryPolicy>;
export type StepRetryAttempt = z.infer<typeof StepRetryAttempt>;
export type StepRetries = z.infer<typeof StepRetries>;
