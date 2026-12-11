import { z } from 'zod';
import type {
  ProductionRunList,
  ProductionRunSummary,
  Run,
  RunList,
  RunOverview,
  Step,
  StepSummary,
} from '@relay/contract';
import { redactDefinition, redactHeadersIn } from '../lib/redact.js';
import type { RunListPage, RunTrace, StepView } from '../services/run-service.js';

const iso = (d: Date): string => d.toISOString();
const isoOrNull = (d: Date | null): string | null => (d === null ? null : iso(d));
const durationMs = (from: Date | null, to: Date | null): number | null =>
  from === null || to === null ? null : Math.max(0, to.getTime() - from.getTime());

// Stored JSON columns as the worker writes them (camelCase records, D-085, D-087). A row that
// doesn't match is a bug in a writer, so it throws (a logged 500) rather than showing a half trace.
const tokens = z.object({ prompt: z.int().nonnegative(), completion: z.int().nonnegative() });
const storedAttempt = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ai_call'),
    call: z.union([z.literal(1), z.literal(2)]),
    promptVersion: z.string(),
    modelRequested: z.string(),
    modelReturned: z.string(),
    messages: z.array(z.object({ role: z.string(), content: z.string() })),
    rawText: z.string(),
    validationErrors: z.array(z.string()),
    tokens,
    finishReason: z.string(),
    meta: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    kind: z.literal('http_call'),
    status: z.int().nullable(),
    replayed: z.boolean(),
    errorCode: z.string().optional(),
  }),
  // REQ-499: written only for workflows with guards.ai_input, which graded refuses.
  z.object({
    kind: z.literal('input_guard'),
    policy: z.enum(['record', 'block', 'require_approval']),
    flagged: z.boolean(),
    score: z.int().nonnegative(),
    // The response schema checks the rule ids; this only reads the stored row.
    rules: z.array(z.string()),
    approval_id: z.string().optional(),
  }),
]);
const storedAttempts = z.array(storedAttempt).nullable();
const storedStepError = z
  .object({
    code: z.string(),
    message: z.string(),
    status: z.int().optional(),
    body: z.unknown().optional(),
  })
  .nullable();

type StoredAttempt = z.infer<typeof storedAttempt>;
type CallAttempt = Exclude<StoredAttempt, { kind: 'input_guard' }>;
type GuardAttempt = Extract<StoredAttempt, { kind: 'input_guard' }>;

function toAttempt(a: CallAttempt): Step['attempts'][number] {
  if (a.kind === 'http_call') {
    return {
      kind: 'http_call',
      status: a.status,
      replayed: a.replayed,
      ...(a.errorCode === undefined ? {} : { error_code: a.errorCode }),
    };
  }
  return {
    kind: 'ai_call',
    call: a.call,
    prompt_version: a.promptVersion,
    model_requested: a.modelRequested,
    model_returned: a.modelReturned,
    messages: a.messages,
    raw_text: a.rawText,
    validation_errors: a.validationErrors,
    tokens: a.tokens,
    finish_reason: a.finishReason,
    ...(a.meta === undefined ? {} : { meta: a.meta }),
  };
}

function toStepError(raw: unknown): Step['error'] {
  const e = storedStepError.parse(raw ?? null);
  if (e === null) return null;
  return {
    code: e.code,
    message: e.message,
    ...(e.status === undefined ? {} : { status: e.status }),
    ...(e.body === undefined ? {} : { body: e.body }),
  };
}

/** A trace step without its payloads (REQ-227). */
interface ResponseProfile {
  readonly production: boolean;
}

const gradedProfile: ResponseProfile = { production: false };

function toStepSummary(
  s: StepView,
  approvalId: string | null,
  profile: ResponseProfile = gradedProfile,
): StepSummary {
  return {
    ...(profile.production && s.carriedFrom !== undefined
      ? {
          carried_from: { run_id: s.carriedFrom.runId, step_seq: s.carriedFrom.stepSeq },
        }
      : {}),
    step_seq: s.stepSeq,
    node_id: s.nodeId,
    type: s.nodeType,
    status: s.status,
    attempt: s.attempt,
    error: toStepError(s.error),
    tokens:
      s.tokensPrompt === null || s.tokensCompletion === null
        ? null
        : { prompt: s.tokensPrompt, completion: s.tokensCompletion },
    idempotency_key: s.idempotencyKey,
    approval_id: approvalId,
    next_attempt_at: isoOrNull(s.nextAttemptAt),
    resume_at: isoOrNull(s.resumeAt),
    started_at: iso(s.startedAt),
    finished_at: isoOrNull(s.finishedAt),
    duration_ms: s.durationMs,
  };
}

export function toStep(
  s: StepView,
  approvalId: string | null,
  profile: ResponseProfile = gradedProfile,
): Step {
  const stored = storedAttempts.parse(s.attempts ?? null) ?? [];
  const calls = stored.filter((a): a is CallAttempt => a.kind !== 'input_guard');
  // Each attempt records its own verdict; the step shows the latest one (REQ-499).
  const guard = stored.filter((a): a is GuardAttempt => a.kind === 'input_guard').at(-1);
  return {
    ...toStepSummary(s, approvalId, profile),
    // The worker stores it redacted already; redacting again keeps an old or hand-written row safe.
    input: redactHeadersIn(s.resolvedInput),
    output: s.output,
    attempts: calls.map(toAttempt),
    ...(guard === undefined
      ? {}
      : {
          guard: {
            policy: guard.policy,
            flagged: guard.flagged,
            score: guard.score,
            rules: guard.rules,
            ...(guard.approval_id === undefined ? {} : { approval_id: guard.approval_id }),
          },
        }),
  };
}

function runHeader(t: RunTrace, profile: ResponseProfile = gradedProfile): Omit<Run, 'steps'> {
  const { run } = t;
  return {
    run_id: run.id,
    workflow_id: run.workflowId,
    workflow_name: run.snapshot.name,
    status: run.status,
    trigger_type: run.triggerType,
    input: { ...run.input },
    error:
      run.error === null
        ? null
        : {
            code: run.error.code,
            message: run.error.message,
            ...(run.error.node_id === undefined ? {} : { node_id: run.error.node_id }),
          },
    current_node_id: run.currentNodeId,
    steps_executed: run.stepsExecuted,
    max_steps: run.snapshot.limits.max_steps,
    ai_tokens_used: run.aiTokensUsed,
    cancel_requested_at: isoOrNull(run.cancelRequestedAt),
    created_at: iso(run.createdAt),
    started_at: isoOrNull(run.startedAt),
    finished_at: isoOrNull(run.finishedAt),
    duration_ms: durationMs(run.startedAt, run.finishedAt),
    // Only a re-run carries it (REQ-230), so every other run reads as it always has.
    ...(run.rerunOf == null ? {} : { rerun_of: run.rerunOf }),
    ...(run.failureOf == null ? {} : { failure_of: run.failureOf }),
    ...(profile.production && run.recoveryOf != null ? { recovery_of: run.recoveryOf } : {}),
    ...(t.recoveryChildId === undefined ? {} : { recovery_child_id: t.recoveryChildId }),
    ...(t.parentRun === undefined
      ? {}
      : { parent_run: { run_id: t.parentRun.runId, step_seq: t.parentRun.stepSeq } }),
    ...(t.childRuns === undefined
      ? {}
      : {
          child_runs: t.childRuns.map((c) => ({
            run_id: c.runId,
            step_seq: c.stepSeq,
            workflow_id: c.workflowId,
            status: c.status,
          })),
        }),
    // Set by the run service only with the flag and for a member (REQ-384, D-1804).
    ...(t.secretBinding === undefined
      ? {}
      : {
          secret_binding: {
            tenant: t.secretBinding.tenant,
            aliases: { ...t.secretBinding.aliases },
          },
        }),
    // The snapshot, secret redacted (REQ-004, REQ-045).
    definition: redactDefinition(run.snapshot),
  };
}

export function toRun(t: RunTrace, profile: ResponseProfile = gradedProfile): Run {
  return {
    ...runHeader(t, profile),
    steps: t.steps.map((s) => toStep(s, t.approvalBySeq.get(s.stepSeq) ?? null, profile)),
  };
}

/** `?steps=summary`: the same run, its steps without input, output and attempts (REQ-227). */
export function toRunOverview(t: RunTrace, profile: ResponseProfile = gradedProfile): RunOverview {
  return {
    ...runHeader(t, profile),
    steps: t.steps.map((s) => toStepSummary(s, t.approvalBySeq.get(s.stepSeq) ?? null, profile)),
  };
}

type RunListRow = RunListPage['runs'][number];

/** A run list row: no snapshot and no input, so nothing to redact (REQ-044). */
function toRunSummary(r: RunListRow): ProductionRunSummary | RunList['runs'][number] {
  const row = {
    run_id: r.id,
    workflow_id: r.workflowId,
    workflow_name: r.workflowName,
    status: r.status,
    trigger_type: r.triggerType,
    error:
      r.error === null
        ? null
        : {
            code: r.error.code,
            message: r.error.message,
            ...(r.error.node_id === undefined ? {} : { node_id: r.error.node_id }),
          },
    created_at: iso(r.createdAt),
    started_at: isoOrNull(r.startedAt),
    finished_at: isoOrNull(r.finishedAt),
    duration_ms: durationMs(r.startedAt, r.finishedAt),
  };
  if (r.retry === undefined) return row;
  // The service reads both for a production page, so one without the other is a wiring bug.
  if (r.steps === undefined) throw new Error(`run ${r.id} has a retry read but no step counts`);
  return {
    ...row,
    steps: { total: r.steps.total, succeeded: r.steps.succeeded },
    retry:
      r.retry === null
        ? null
        : {
            node_id: r.retry.nodeId,
            step_seq: r.retry.stepSeq,
            failed_attempts: r.retry.failedAttempts,
            max_attempts: r.retry.maxAttempts,
            next_attempt_at: iso(r.retry.nextAttemptAt),
          },
  };
}

export function toRunList(page: RunListPage): RunList | ProductionRunList {
  return { runs: page.runs.map(toRunSummary), next_cursor: page.nextCursor };
}
