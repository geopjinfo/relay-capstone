import { z } from 'zod';
import { Timestamp } from './common.js';

/**
 * The fixed bounds a node retry policy sits inside (REQ-584). The engine's NODE_RETRY_BOUNDS and
 * migration 0076's checks hold the same numbers; a contract test keeps them equal.
 */
export const RETRY_POLICY_MAX_ATTEMPTS = 10;
export const RETRY_POLICY_MIN_BASE_MS = 100;
export const RETRY_POLICY_MAX_BASE_MS = 60_000;
export const RETRY_POLICY_MAX_CAP_MS = 900_000;

/** The step error codes whose class the failure decides; a policy may list only these. */
export const RetryableCode = z.enum([
  'connection_token_failed',
  'secret_unavailable',
  'upstream_http',
  'upstream_network',
  'upstream_timeout',
]);
export type RetryableCode = z.infer<typeof RetryableCode>;

const MaxAttempts = z
  .int()
  .min(1)
  .max(RETRY_POLICY_MAX_ATTEMPTS)
  .describe('Attempts in all, the first included; 1 never retries');
const BaseMs = z
  .int()
  .min(RETRY_POLICY_MIN_BASE_MS)
  .max(RETRY_POLICY_MAX_BASE_MS)
  .describe('The first retry waits about this long; each later one doubles it, up to cap_ms');
const CapMs = z.int().max(RETRY_POLICY_MAX_CAP_MS).describe('The longest wait between attempts');
const RetryOn = z
  .array(RetryableCode)
  .max(5)
  .describe(
    'The error codes this step retries. A code left out ends the run failed on its first ' +
      'occurrence. A permanent failure is never retried, whatever is listed.',
  );

/**
 * A new version of a node's retry policy (REQ-584). `version` is the version the writer read, 0
 * for none; the write is refused with 409 if another landed first.
 */
export const PutRetryPolicyRequest = z
  .strictObject({
    version: z.int().min(0).max(2_147_483_646),
    max_attempts: MaxAttempts,
    base_ms: BaseMs,
    cap_ms: CapMs,
    retry_on: RetryOn.refine(
      (codes) => new Set(codes).size === codes.length,
      'retry_on must be unique',
    ),
  })
  .refine((v) => v.cap_ms >= v.base_ms, {
    error: 'cap_ms must be at least base_ms',
    path: ['cap_ms'],
  });
export type PutRetryPolicyRequest = z.infer<typeof PutRetryPolicyRequest>;

export const RetryPolicy = z.strictObject({
  workflow_id: z.string(),
  node_id: z.string(),
  version: z.int().positive(),
  max_attempts: MaxAttempts,
  base_ms: BaseMs,
  cap_ms: CapMs,
  retry_on: RetryOn,
  created_by: z.string(),
  created_at: Timestamp,
});
export type RetryPolicy = z.infer<typeof RetryPolicy>;

export const RetryPolicyList = z.strictObject({
  policies: z.array(RetryPolicy).describe("Each node's newest version, by node id"),
});
export type RetryPolicyList = z.infer<typeof RetryPolicyList>;

export const RetryPolicyParams = z.strictObject({
  workflowId: z.string().min(1).max(100),
  nodeId: z.string().min(1).max(100),
});
export type RetryPolicyParams = z.infer<typeof RetryPolicyParams>;
