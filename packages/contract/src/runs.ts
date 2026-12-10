import { z } from 'zod';
import { DurationMs, JsonObject, QueryInt, Timestamp } from './common.js';
import { IDEMPOTENCY_SOURCES, IDEMPOTENCY_SUPPORT } from './idempotency.js';
import { RUN_STATUSES } from './run-statuses.js';
import { RedactedDefinition } from './workflows.js';

export { RUN_STATUSES, type RunStatus } from './run-statuses.js';

export const STEP_STATUSES = [
  'dispatching',
  'retry_wait',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
] as const;

export type StepStatus = (typeof STEP_STATUSES)[number];

export const RunStatusSchema = z.enum(RUN_STATUSES);
export const StepStatusSchema = z.enum(STEP_STATUSES);

export const RunError = z.strictObject({
  code: z.string(),
  message: z.string(),
  node_id: z.string().optional(),
});

export const StepError = z.strictObject({
  code: z.string(),
  message: z.string(),
  /** `upstream_http` only: the upstream status and parsed body. */
  status: z.int().optional(),
  body: z.unknown().optional(),
});

export const TokenUsage = z.strictObject({
  prompt: z.int().nonnegative(),
  completion: z.int().nonnegative(),
});

/** One model call of an `ai` attempt: call 1 first, call 2 the repair (D-085). */
export const AiCallAttempt = z.strictObject({
  kind: z.literal('ai_call'),
  call: z.union([z.literal(1), z.literal(2)]),
  prompt_version: z.string(),
  model_requested: z.string(),
  model_returned: z.string(),
  messages: z.array(z.strictObject({ role: z.string(), content: z.string() })),
  raw_text: z.string(),
  validation_errors: z.array(z.string()),
  tokens: TokenUsage,
  finish_reason: z.string(),
  meta: z.record(z.string(), z.string()).optional(),
});

/** One send of a side-effect node; `replayed` is the receiver's idempotency hit (D-087). */
export const HttpCallAttempt = z.strictObject({
  kind: z.literal('http_call'),
  status: z.int().nullable(),
  replayed: z.boolean(),
  error_code: z.string().optional(),
});

export const Attempt = z.discriminatedUnion('kind', [AiCallAttempt, HttpCallAttempt]);

/** One row of the trace (AC §3, REQ-022). */
export const Step = z.strictObject({
  step_seq: z.int().positive(),
  node_id: z.string(),
  type: z.string(),
  status: StepStatusSchema,
  attempt: z.int().positive(),
  /** Params after templates, credential headers redacted (REQ-045). */
  input: z.unknown(),
  output: z.unknown(),
  error: StepError.nullable(),
  attempts: z.array(Attempt),
  tokens: TokenUsage.nullable(),
  idempotency_key: z.string().nullable(),
  /** Approval steps: the approval this gate step created. */
  approval_id: z.string().nullable(),
  next_attempt_at: Timestamp.nullable(),
  resume_at: Timestamp.nullable(),
  started_at: Timestamp,
  finished_at: Timestamp.nullable(),
  duration_ms: DurationMs.nullable(),
});

/** How a run started; not the definition's trigger types, which include `schedule`. */
// 'schedule' is v2 (REQ-233): only the production scheduler starts such a run. 'on_failure' is v2
// (REQ-238): failure routing starts it for a source failure, and re-runs keep that trigger type.
// 'call_workflow' is v2 (REQ-285): a parent run's call_workflow step starts it as a child.
export const RUN_TRIGGER_TYPES = [
  'manual',
  'webhook',
  'schedule',
  'on_failure',
  'call_workflow',
] as const;

/** `GET /runs/{runId}`. `definition` is the snapshot, its secret redacted (REQ-004, REQ-045). */
export const Run = z.strictObject({
  run_id: z.string(),
  workflow_id: z.string(),
  /** The name in the run's snapshot (REQ-227). */
  workflow_name: z.string(),
  status: RunStatusSchema,
  trigger_type: z.enum(RUN_TRIGGER_TYPES),
  input: JsonObject,
  error: RunError.nullable(),
  current_node_id: z.string().nullable(),
  steps_executed: z.int().nonnegative(),
  max_steps: z.int().positive(),
  ai_tokens_used: z.int().nonnegative(),
  cancel_requested_at: Timestamp.nullable(),
  created_at: Timestamp,
  started_at: Timestamp.nullable(),
  finished_at: Timestamp.nullable(),
  duration_ms: DurationMs.nullable(),
  /** The run this one re-runs (REQ-230); present only on a re-run. */
  rerun_of: z.string().optional(),
  /** The failed run this handler run was started for (REQ-238); present only on such a run. */
  failure_of: z.string().optional(),
  definition: RedactedDefinition,
  steps: z.array(Step),
});

/**
 * `POST /runs/{runId}/rerun` (REQ-230, production profile): a finished run again, as a new run.
 * `confirm` must be true, so a client can't re-run by accident: the console shows the impact
 * preview first (REQ-368). `input` replaces the original input; omitted, it is reused.
 * `version` is `original` (the default: the version the run executed, D-R) or `current`.
 */
export const RerunRequest = z.strictObject({
  confirm: z.literal(true),
  input: JsonObject.optional(),
  version: z.enum(['original', 'current']).default('original'),
  acknowledge_repeats: z
    .literal(true)
    .optional()
    .describe(
      "The caller saw that side effects may repeat under the new run's keys; recorded in the audit row (REQ-482)",
    ),
});

/** The new run, queued, with the run it re-runs and the version it will execute. */
export const RerunResponse = z.strictObject({
  run_id: z.string(),
  status: z.literal('queued'),
  rerun_of: z.string(),
  workflow_version: z.int().positive(),
});

const RerunEffect = z.strictObject({ node_id: z.string(), step_seq: z.int().positive() });

/** Source-run impact, without step payloads or writes (REQ-368). */
export const RerunPreview = z.strictObject({
  already_happened: z.array(RerunEffect),
  may_have_happened: z.array(RerunEffect),
  could_happen: z.array(z.strictObject({ node_id: z.string() })),
  gates: z.array(z.strictObject({ node_id: z.string(), action: z.literal('ask_again') })),
  may_repeat_up_to: z.int().nonnegative(),
  idempotency_key_format: z.literal('{run_id}:{step_seq}'),
  effects: z
    .array(
      z.strictObject({
        node_id: z.string(),
        support: z.enum(IDEMPOTENCY_SUPPORT),
        source: z.enum(IDEMPOTENCY_SOURCES),
        by: z.string().nullable(),
      }),
    )
    .optional()
    .describe(
      "Each listed side-effect node's idempotency badge within one run (REQ-480); a re-run's keys are new, so any of them may repeat (REQ-482). Always sent since REQ-482; optional so a console reads an older api",
    ),
  acknowledgement_required: z
    .boolean()
    .optional()
    .describe(
      'True when any list has an entry: the console asks for an acknowledgement first. Always sent since REQ-482',
    ),
});

export type RerunPreview = z.infer<typeof RerunPreview>;

/** A step without its payloads: `GET /runs/{runId}?steps=summary` (REQ-227). */
export const StepSummary = Step.omit({ input: true, output: true, attempts: true });

/** The run with summary steps; fetch one step's I/O from `GET /runs/{runId}/steps/{stepSeq}`. */
export const RunOverview = Run.extend({ steps: z.array(StepSummary) });

/** Both are strict, so a reply matches exactly one of them. */
export const RunResponse = z.union([Run, RunOverview]);

export const RunParams = z.strictObject({ runId: z.string().min(1) });

/**
 * `GET /runs/{runId}` query. `steps=summary` leaves out each step's input, output and attempts
 * (REQ-227). Not strict: v1 had no query schema here and ignored unknown parameters.
 */
export const RunQuery = z.object({
  steps: z
    .enum(['full', 'summary'])
    .optional()
    .describe('summary leaves out step input, output and attempts; default full'),
});

export const StepParams = z.strictObject({
  runId: z.string().min(1),
  stepSeq: QueryInt.pipe(z.int().min(1)),
});

export const MAX_PAGE_SIZE = 200;
export const DEFAULT_PAGE_SIZE = 50;

/**
 * A list time bound: UTC, at most microseconds (what Postgres stores) and no year 0, which
 * Postgres lacks, so every bound that passes here also casts to timestamptz.
 */
export const BoundTime = Timestamp.regex(
  /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/,
  'must be a UTC time with at most microseconds',
);

/** `GET /runs` query (REQ-077, REQ-225). Every parameter is optional; filters combine with AND. */
export const RunListQuery = z.strictObject({
  workflowId: z.string().min(1).optional().describe('Only runs of this workflow'),
  limit: QueryInt.pipe(z.int().min(1).max(MAX_PAGE_SIZE))
    .default(DEFAULT_PAGE_SIZE)
    .describe(`Rows per page, 1 to ${String(MAX_PAGE_SIZE)}; default ${String(DEFAULT_PAGE_SIZE)}`),
  cursor: z
    .string()
    .min(1)
    .optional()
    .describe("The previous page's next_cursor, passed back unchanged; opaque"),
  status: z
    .string()
    .transform((v) => [...new Set(v.split(','))])
    .pipe(z.array(RunStatusSchema).min(1))
    .optional()
    .describe('Only runs in one of these statuses, comma-separated (REQ-225)'),
  trigger: z.enum(RUN_TRIGGER_TYPES).optional().describe('Only runs started this way'),
  errorCode: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be an error code')
    .optional()
    .describe('Only runs that ended with this error.code'),
  createdFrom: BoundTime.optional().describe('Only runs created at or after this time'),
  createdTo: BoundTime.optional().describe('Only runs created before this time'),
  idPrefix: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be 1 to 64 letters, digits, _ or -')
    .optional()
    .describe('Only runs whose run_id starts with this'),
});

/**
 * `GET /runs` under the production profile: the graded query plus `unacknowledged` (REQ-372).
 * The graded schema stays strict and unchanged, so a graded stack still refuses the parameter.
 */
export const ProductionRunListQuery = RunListQuery.extend({
  unacknowledged: z
    .literal('true')
    .optional()
    .describe('Only runs nobody has acknowledged with POST /runs/{runId}/acknowledge (REQ-372)'),
  retrying: z
    .literal('true')
    .optional()
    .describe('Only running runs with a step waiting to retry after a failed attempt (REQ-369)'),
  minDurationMs: z
    .string()
    .regex(/^[1-9][0-9]{0,8}$/, 'must be a whole number over 0')
    .transform(Number)
    .optional()
    .describe('Only finished runs that took at least this long, started to finished (REQ-227)'),
});

/** `POST /runs/{runId}/acknowledge` (REQ-372): when the run was first acknowledged. */
export const RunAcknowledgement = z.strictObject({
  run_id: z.string(),
  acknowledged_at: Timestamp.describe(
    'When the run was first acknowledged; acknowledging again keeps this time and writes nothing',
  ),
});

/** A row of `GET /runs`: no snapshot, no input, so nothing to redact (REQ-044). */
export const RunSummary = z.strictObject({
  run_id: z.string(),
  workflow_id: z.string(),
  /** The name in the run's snapshot (REQ-227). */
  workflow_name: z.string(),
  status: RunStatusSchema,
  trigger_type: z.enum(RUN_TRIGGER_TYPES),
  error: RunError.nullable(),
  created_at: Timestamp,
  started_at: Timestamp.nullable(),
  finished_at: Timestamp.nullable(),
  /** From started_at to finished_at; null until the run has both (REQ-227). */
  duration_ms: DurationMs.nullable(),
});

/** A run's step waiting in `retry_wait` for its next attempt (REQ-369). */
export const RunRetry = z.strictObject({
  node_id: z.string(),
  step_seq: z.int().min(1),
  failed_attempts: z.int().min(1).describe('Attempts of this step that have failed so far'),
  max_attempts: z
    .int()
    .min(1)
    .describe(
      'Attempts the step gets in all: its node policy pinned at run start, else the worker rule (REQ-369)',
    ),
  next_attempt_at: Timestamp.describe('When the next attempt may start'),
});

/** How far a listed run got: its step rows so far, and how many of them succeeded (REQ-227). */
export const RunStepCounts = z.strictObject({
  total: z.int().nonnegative().describe('Step rows the run has written, one per step executed'),
  succeeded: z.int().nonnegative().describe('Of those, the ones that succeeded'),
});

/** A `GET /runs` row under the production profile: the graded row plus its open retry. */
export const ProductionRunSummary = RunSummary.extend({
  retry: RunRetry.nullable().describe(
    'The step waiting to retry, while the run is running and one is; else null (REQ-369)',
  ),
  steps: RunStepCounts.describe('How far the run got, counted from its step rows (REQ-227)'),
});

export const RunList = z.strictObject({
  runs: z.array(RunSummary).describe('Newest first'),
  /** Pass back as `cursor` for the next page; null on the last page. */
  next_cursor: z
    .string()
    .nullable()
    .describe('Pass back as cursor for the next page; null on the last page'),
});

/** `GET /runs` under the production profile: rows carry their open retry (REQ-369). */
export const ProductionRunList = RunList.extend({
  runs: z.array(ProductionRunSummary).describe('Newest first'),
});

/** `POST /runs/{runId}/cancel`: 200 when the api ended it, 202 when a worker will (SAD 9h). */
export const CancelResponse = z.strictObject({
  run_id: z.string(),
  status: RunStatusSchema,
  cancel_requested_at: Timestamp.nullable(),
});

export type RunError = z.infer<typeof RunError>;
export type StepError = z.infer<typeof StepError>;
export type TokenUsage = z.infer<typeof TokenUsage>;
export type AiCallAttempt = z.infer<typeof AiCallAttempt>;
export type HttpCallAttempt = z.infer<typeof HttpCallAttempt>;
export type Attempt = z.infer<typeof Attempt>;
export type RunParams = z.infer<typeof RunParams>;
export type RunQuery = z.infer<typeof RunQuery>;
export type StepSummary = z.infer<typeof StepSummary>;
export type RunOverview = z.infer<typeof RunOverview>;
export type StepParams = z.infer<typeof StepParams>;
export type Step = z.infer<typeof Step>;
export type Run = z.infer<typeof Run>;
/**
 * `GET /runs/{runId}/version` (REQ-374, production profile): the version a run executes and the
 * one its workflow serves now, so a reader can compare them. Its own route, since the run shape
 * is v1's and strict clients parse it.
 */
export const RunVersion = z.strictObject({
  run_id: z.string(),
  workflow_id: z.string(),
  workflow_version: z
    .int()
    .positive()
    .nullable()
    .describe('The version this run executes; null for runs from before versions'),
  current_version: z
    .int()
    .positive()
    .nullable()
    .describe('The version the workflow serves now; null while it is a draft'),
});
export type RunVersion = z.infer<typeof RunVersion>;
export type RunListQuery = z.infer<typeof RunListQuery>;
export type RunSummary = z.infer<typeof RunSummary>;
export type RunList = z.infer<typeof RunList>;
export type RunRetry = z.infer<typeof RunRetry>;
export type ProductionRunSummary = z.infer<typeof ProductionRunSummary>;
export type RunStepCounts = z.infer<typeof RunStepCounts>;
export type ProductionRunList = z.infer<typeof ProductionRunList>;
export type ProductionRunListQuery = z.infer<typeof ProductionRunListQuery>;
export type RunAcknowledgement = z.infer<typeof RunAcknowledgement>;
export type CancelResponse = z.infer<typeof CancelResponse>;
export type RerunRequest = z.infer<typeof RerunRequest>;
export type RerunResponse = z.infer<typeof RerunResponse>;
