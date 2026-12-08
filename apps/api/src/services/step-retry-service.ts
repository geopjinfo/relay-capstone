import type {
  RetryPolicyRepository,
  RunRepository,
  StepRecord,
  StepRepository,
  UnitOfWork,
} from '@relay/db';
import { baseDelayMs, classifyHttpStatus, stepCodeClass, type RetryPolicy } from '@relay/engine';
import type { RetryReason, StepRetries, StepRetryAttempt, StepRetryPolicy } from '@relay/contract';
import { fail, ok, type Result } from './result.js';

export interface StepRetryRepositories {
  readonly runs: Pick<RunRepository, 'load'>;
  readonly steps: Pick<StepRepository, 'getForRun'>;
  readonly retryPolicies: Pick<RetryPolicyRepository, 'pinnedFor'>;
}

export interface StepRetryService {
  /** The policy a step ran under and each attempt's class and wait (REQ-386). */
  explain(runId: string, stepSeq: number): Promise<Result<StepRetries>>;
}

/** The stored error's code and upstream status; the column is jsonb the worker wrote. */
function errorOf(error: unknown): { code: string | null; status: number | null } {
  if (typeof error !== 'object' || error === null) return { code: null, status: null };
  const code: unknown = Reflect.get(error, 'code');
  const status: unknown = Reflect.get(error, 'status');
  return {
    code: typeof code === 'string' ? code : null,
    status: typeof status === 'number' && Number.isInteger(status) ? status : null,
  };
}

/**
 * Why the worker gave up on a failed last attempt, checked in decideRetry's order. The failure's
 * own class isn't stored, so a transient-looking code that still stopped early was judged
 * permanent by its step.
 */
function giveUpReason(
  code: string | null,
  status: number | null,
  attempt: number,
  policy: StepRetryPolicy,
): RetryReason {
  if (code !== null && stepCodeClass(code) === 'permanent') return 'permanent_code';
  if (code === 'upstream_http' && status !== null && classifyHttpStatus(status) === 'permanent')
    return 'permanent_status';
  if (code !== null && policy.retry_on !== null && !policy.retry_on.includes(code))
    return 'not_in_retry_on';
  if (attempt >= policy.max_attempts) return 'attempts_exhausted';
  return 'not_retryable_here';
}

/** Equal jitter draws floor(d/2 + u*d/2) with u in [0, 1), so the wait is in [floor(d/2), d - 1]. */
function backoffWindow(attempt: number, policy: StepRetryPolicy): { min: number; max: number } {
  const engine: RetryPolicy = {
    maxAttempts: policy.max_attempts,
    baseMs: policy.base_ms,
    capMs: policy.cap_ms,
  };
  const delay = baseDelayMs(attempt, engine);
  const min = Math.floor(delay / 2);
  return { min, max: Math.max(min, delay - 1) };
}

export function explainAttempts(
  step: StepRecord,
  policy: StepRetryPolicy,
  /** A cancel during the result checkpoint stores `failed` without asking the retry rule. */
  runCancelled = false,
): StepRetryAttempt[] {
  const { code, status } = errorOf(step.error);
  const retried = (attempt: number, last: boolean): StepRetryAttempt => ({
    attempt,
    outcome: 'retried',
    error_code: last ? code : null,
    status: last ? status : null,
    class: 'transient',
    reason: 'transient',
    backoff_ms: backoffWindow(attempt, policy),
  });
  const rows: StepRetryAttempt[] = [];
  // Every attempt before the step's current one failed transiently: that is the only way the
  // worker moves a step to its next attempt.
  for (let n = 1; n < step.attempt; n++) rows.push(retried(n, false));
  const last = step.attempt;
  const plain = { attempt: last, error_code: null, status: null, class: null, reason: null };
  switch (step.status) {
    case 'retry_wait':
      rows.push(retried(last, true));
      break;
    case 'succeeded':
      rows.push({ ...plain, outcome: 'succeeded', backoff_ms: null });
      break;
    case 'failed': {
      if (runCancelled) {
        rows.push({ ...plain, outcome: 'stopped', error_code: code, status, backoff_ms: null });
        break;
      }
      const reason = giveUpReason(code, status, last, policy);
      // The failure's own class isn't stored, so a code the rule would retry isn't called
      // transient: the step may have marked it permanent (REQ-487's sends do).
      const permanent =
        reason === 'permanent_code' ||
        reason === 'permanent_status' ||
        reason === 'not_retryable_here';
      rows.push({
        attempt: last,
        outcome: 'failed',
        error_code: code,
        status,
        class: permanent ? 'permanent' : null,
        reason,
        backoff_ms: null,
      });
      break;
    }
    // A cancel of a step waiting to retry lands here too; the attempt it stops never started.
    case 'cancelled':
      rows.push({ ...plain, outcome: 'stopped', backoff_ms: null });
      break;
    case 'dispatching':
    case 'waiting':
      rows.push({ ...plain, outcome: 'in_progress', backoff_ms: null });
      break;
  }
  return rows;
}

export function createStepRetryService(deps: {
  readonly uow: UnitOfWork<StepRetryRepositories>;
  /** The worker-wide rule, from the same env the worker reads (HTTP_MAX_RETRIES and friends). */
  readonly workerRule: RetryPolicy;
  /** RELAY_RETRY_POLICIES: a run follows its node's pinned policy version (REQ-584). */
  readonly nodePolicies: boolean;
}): StepRetryService {
  const worker: StepRetryPolicy = {
    source: 'worker',
    version: null,
    max_attempts: deps.workerRule.maxAttempts,
    base_ms: deps.workerRule.baseMs,
    cap_ms: deps.workerRule.capMs,
    retry_on: null,
  };
  return {
    explain: (runId, stepSeq) =>
      deps.uow.transaction(async (repos) => {
        // The run first: it is the workspace-scoped read, so another tenant's run 404s.
        const run = await repos.runs.load(runId);
        if (run === null) return fail('not_found', `Run ${runId} not found`);
        const step = await repos.steps.getForRun(runId, stepSeq);
        if (step === null) return fail('not_found', `Run ${runId} has no step ${String(stepSeq)}`);
        const pinned = deps.nodePolicies
          ? await repos.retryPolicies.pinnedFor(runId, step.nodeId)
          : null;
        const policy: StepRetryPolicy =
          pinned === null
            ? worker
            : {
                source: 'node',
                version: pinned.version,
                max_attempts: pinned.maxAttempts,
                base_ms: pinned.baseMs,
                cap_ms: pinned.capMs,
                retry_on: [...pinned.retryOn],
              };
        return ok({
          run_id: run.id,
          step_seq: step.stepSeq,
          node_id: step.nodeId,
          policy,
          attempts: explainAttempts(step, policy, run.status === 'cancelled'),
          next_attempt_at:
            step.status === 'retry_wait' && step.nextAttemptAt !== null
              ? step.nextAttemptAt.toISOString()
              : null,
        });
      }),
  };
}
