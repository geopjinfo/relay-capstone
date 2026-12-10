import { DomainError } from '../errors.js';
import type { ErrorClass, StepErrorCode, StepResult } from '../types.js';

export interface RetryPolicy {
  /** HTTP_MAX_RETRIES + 1: the first attempt plus the retries. */
  readonly maxAttempts: number;
  readonly baseMs: number;
  readonly capMs: number;
  /**
   * A node's own retry policy (REQ-584) lists the codes it retries; anything else gives up. The
   * worker-wide v1 policy leaves it out and retries every transient code.
   */
  readonly retryOn?: readonly StepErrorCode[];
}

export function retryPolicy(config: {
  readonly httpMaxRetries: number;
  readonly retryBaseMs: number;
  readonly retryCapMs: number;
}): RetryPolicy {
  const { httpMaxRetries, retryBaseMs, retryCapMs } = config;
  // The env schema validates these too; this keeps the engine honest when it's called directly.
  if (!Number.isInteger(httpMaxRetries) || httpMaxRetries < 0)
    throw new DomainError('invalid_argument', 'httpMaxRetries must be an integer >= 0');
  if (!(retryBaseMs > 0) || !(retryCapMs >= retryBaseMs))
    throw new DomainError('invalid_argument', 'need 0 < retryBaseMs <= retryCapMs');
  return Object.freeze({ maxAttempts: httpMaxRetries + 1, baseMs: retryBaseMs, capMs: retryCapMs });
}

/** Timeouts and connection errors are transient by code; for an HTTP status, only 5xx, 408 and 429 are (REQ-054). */
export function classifyHttpStatus(status: number): ErrorClass {
  return (status >= 500 && status <= 599) || status === 408 || status === 429
    ? 'transient'
    : 'permanent';
}

// Every step code, classified. `permanent` describes the request or the run, not the upstream's
// health, so retrying can't help whatever class a caller set. `caller` trusts the class the client
// gave its UpstreamError. A new code is a compile error here until it's classified.
const CODE_CLASS: Readonly<Record<StepErrorCode, 'permanent' | 'caller'>> = {
  max_steps_exceeded: 'permanent',
  max_reclaims_exceeded: 'permanent',
  snapshot_mismatch: 'permanent',
  template_unresolved: 'permanent',
  approval_required: 'permanent',
  ai_output_invalid: 'permanent',
  // REQ-234: the run's budget is spent; a retry would only spend more.
  ai_token_cap: 'permanent',
  // REQ-417: the budget is spent until an admin raises it or the month turns; a retry can't fit.
  ai_budget_exceeded: 'permanent',
  // REQ-289: the allowlist is worker config; a retry asks for the same model.
  ai_model_not_allowed: 'permanent',
  response_too_large: 'permanent',
  upstream_invalid_response: 'permanent',
  invalid_comparison: 'permanent',
  invalid_url: 'permanent',
  invalid_request: 'permanent',
  destination_blocked: 'permanent',
  // REQ-223: a revoked or missing pin stays so; a key outage passes on to a later attempt.
  secret_revoked: 'permanent',
  secret_unavailable: 'caller',
  // REQ-460: an admin turned the connection off, or it can't fill the header it was put in;
  // neither changes on its own.
  connection_disabled: 'permanent',
  connection_unusable: 'permanent',
  // REQ-466: a token endpoint that is down or busy may answer next time; a refusal won't.
  connection_token_failed: 'caller',
  // REQ-466 part two: only a person consenting again fixes a missing or refused grant.
  connection_consent_required: 'permanent',
  // REQ-497: the same program on the same input fails the same way.
  code_error: 'permanent',
  // REQ-623: the same value and routing give the same answer on every try.
  no_route_matched: 'permanent',
  invalid_routing: 'permanent',
  // REQ-284: the deadline has passed; waiting again would be a new wait, not a retry.
  wait_timed_out: 'permanent',
  child_run_failed: 'permanent',
  child_run_refused: 'permanent',
  child_run_timed_out: 'permanent',
  // REQ-499: the same input trips the same rules on every try.
  ai_input_flagged: 'permanent',
  // REQ-416: only an admin minting the workspace's run key fixes a missing or unreadable one.
  ai_run_key_missing: 'permanent',
  // REQ-754: only a workspace key or a plan change fixes a step with no key it may use.
  ai_key_required: 'permanent',
  // REQ-626: a bad address, a refused domain or a worker with no transport stays so.
  invalid_email: 'permanent',
  recipient_not_allowed: 'permanent',
  email_unavailable: 'permanent',
  // REQ-463: a bad name or URL, or files over the budget, are the same on every try.
  invalid_attachment: 'permanent',
  // REQ-494: a pinned version never changes, so a missing operation stays missing.
  operation_unavailable: 'permanent',
  invalid_params: 'permanent',
  output_mismatch: 'permanent',
  // REQ-475: a missing base or one filled by another model needs a person, not another try.
  knowledge_base_unavailable: 'permanent',
  // REQ-765: the org's plan leaves the step's type out; only a plan change helps.
  not_in_plan: 'permanent',
  // REQ-752: the org's AI spend is at its plan's limit until the month turns or the plan grows.
  plan_limit_reached: 'permanent',
  // REQ-752: a stored limit that isn't a whole number stays so until an operator fixes the plan.
  plan_limit_unreadable: 'permanent',
  upstream_timeout: 'caller',
  upstream_network: 'caller',
  upstream_http: 'caller',
};

/** Capped exponential: base * 2^(attempt - 1), at most cap. `attempt` is the one that just failed. */
export function baseDelayMs(attempt: number, policy: RetryPolicy): number {
  // Past 2^31 the product is far beyond any cap; stop the exponent before it overflows to Infinity.
  const exponent = Math.min(Math.max(attempt - 1, 0), 31);
  return Math.min(policy.capMs, policy.baseMs * 2 ** exponent);
}

/**
 * Equal jitter (D-012): half the delay fixed, half random. `unit` is a random number in [0, 1)
 * that the worker supplies, so the engine stays deterministic.
 */
export function equalJitterMs(baseMs: number, unit: number): number {
  if (!(unit >= 0 && unit < 1)) throw new DomainError('invalid_argument', 'unit must be in [0, 1)');
  return Math.floor(baseMs / 2 + (unit * baseMs) / 2);
}

export type RetryDecision =
  | { readonly kind: 'retry'; readonly nextAttempt: number; readonly baseDelayMs: number }
  | { readonly kind: 'give_up' };

/**
 * After a failed attempt: retry a transient failure while attempts are left, else give up and end
 * the run failed with this error. The retry is persisted as retry_wait; nothing sleeps (SAD 9b).
 */
export function decideRetry(
  result: Extract<StepResult, { kind: 'failed' }>,
  attempt: number,
  policy: RetryPolicy,
): RetryDecision {
  if (!Number.isInteger(attempt) || attempt < 1)
    throw new DomainError('invalid_argument', 'attempt must be an integer of at least 1');
  if (result.class === 'permanent' || CODE_CLASS[result.error.code] === 'permanent')
    return { kind: 'give_up' };
  if (policy.retryOn !== undefined && !policy.retryOn.includes(result.error.code))
    return { kind: 'give_up' };
  if (attempt >= policy.maxAttempts) return { kind: 'give_up' };
  return { kind: 'retry', nextAttempt: attempt + 1, baseDelayMs: baseDelayMs(attempt, policy) };
}

function isStepCode(code: string): code is StepErrorCode {
  return Object.hasOwn(CODE_CLASS, code);
}

/**
 * How decideRetry treats a stored error code, for readers explaining a past decision (REQ-386):
 * `permanent` never retries, `caller` follows the failure's own class, null is a code this engine
 * doesn't know.
 */
export function stepCodeClass(code: string): 'permanent' | 'caller' | null {
  return isStepCode(code) ? CODE_CLASS[code] : null;
}

/**
 * The codes a node's retry policy may list (REQ-584): the ones whose class the failure itself
 * decides. A permanent code stays permanent, so a policy can narrow v1's retries, never widen them.
 */
export const RETRYABLE_STEP_CODES: readonly StepErrorCode[] = Object.freeze(
  Object.keys(CODE_CLASS)
    .filter(isStepCode)
    .filter((c) => CODE_CLASS[c] === 'caller')
    .sort(),
);

/** The fixed bounds a node's retry policy must sit inside (REQ-584, D-1476). */
export const NODE_RETRY_BOUNDS = Object.freeze({
  maxAttempts: { min: 1, max: 10 },
  baseMs: { min: 100, max: 60_000 },
  // Fifteen minutes: past that a wait belongs in a delay step, not a retry.
  capMs: { max: 900_000 },
});

export interface NodeRetryPolicyInput {
  readonly maxAttempts: number;
  readonly baseMs: number;
  readonly capMs: number;
  readonly retryOn: readonly string[];
}

const inRange = (n: number, min: number, max: number): boolean =>
  Number.isInteger(n) && n >= min && n <= max;

/** Why a node retry policy can't be used, in wire names; empty when it can. */
export function nodeRetryPolicyProblems(input: NodeRetryPolicyInput): string[] {
  const { maxAttempts, baseMs, capMs } = NODE_RETRY_BOUNDS;
  const problems: string[] = [];
  if (!inRange(input.maxAttempts, maxAttempts.min, maxAttempts.max))
    problems.push(
      `max_attempts must be an integer from ${String(maxAttempts.min)} to ${String(maxAttempts.max)}`,
    );
  if (!inRange(input.baseMs, baseMs.min, baseMs.max))
    problems.push(`base_ms must be an integer from ${String(baseMs.min)} to ${String(baseMs.max)}`);
  if (!inRange(input.capMs, input.baseMs, capMs.max))
    problems.push(`cap_ms must be an integer from base_ms to ${String(capMs.max)}`);
  const seen = new Set<string>();
  for (const code of input.retryOn) {
    if (seen.has(code)) problems.push(`retry_on lists ${code} twice`);
    seen.add(code);
    if (!isStepCode(code) || !RETRYABLE_STEP_CODES.includes(code)) {
      const allowed = RETRYABLE_STEP_CODES.join(', ').replace(/, (?=[^,]*$)/, ' and ');
      problems.push(`retry_on can only list ${allowed}; ${code} is never retried`);
    }
  }
  return problems;
}

/** A stored node retry policy as the engine uses it; throws if it is outside the bounds. */
export function nodeRetryPolicy(input: NodeRetryPolicyInput): RetryPolicy {
  const problems = nodeRetryPolicyProblems(input);
  if (problems.length > 0) throw new DomainError('invalid_argument', problems.join('; '));
  return Object.freeze({
    maxAttempts: input.maxAttempts,
    baseMs: input.baseMs,
    capMs: input.capMs,
    retryOn: Object.freeze(input.retryOn.filter(isStepCode)),
  });
}
