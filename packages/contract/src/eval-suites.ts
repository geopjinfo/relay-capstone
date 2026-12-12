import { z } from 'zod';
import { JsonObject, QueryInt, Timestamp } from './common.js';

/** Eval suites (REQ-283): the limits the api, the table and the console share. */
export const EVAL_SUITE_LIMITS = Object.freeze({
  cases: 200,
  expectedFields: 20,
  promptBytes: 32 * 1024,
  outputSchemaBytes: 16 * 1024,
  caseInputBytes: 8 * 1024,
  bodyBytes: 1024 * 1024,
  /** Runs queued or running per workspace; the api's start and the schedule fire both hold it. */
  activeRuns: 3,
});

const NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const EvalSuiteName = z
  .string()
  .regex(NAME)
  .describe('1 to 64 lowercase letters, digits, _, . and -, starting with a letter or digit');

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Whether a string or key anywhere in `value` holds NUL or an unpaired surrogate. Postgres refuses
 * both in jsonb and turns a surrogate in text into U+FFFD, so the next equal save would no longer
 * look equal.
 */
function holdsUnstorable(value: unknown): boolean {
  const bad = (s: string): boolean => s.includes('\u0000') || LONE_SURROGATE.test(s);
  const stack: unknown[] = [value];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (typeof next === 'string') {
      if (bad(next)) return true;
    } else if (Array.isArray(next)) {
      const items: unknown[] = next;
      for (const item of items) stack.push(item);
    } else if (typeof next === 'object' && next !== null) {
      for (const [key, v] of Object.entries(next)) {
        if (bad(key)) return true;
        stack.push(v);
      }
    }
  }
  return false;
}

const ExpectedValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const EvalCase = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z0-9_.-]{1,64}$/)
    .describe('Unique within the suite'),
  input: JsonObject.describe('Fills the prompt as {{trigger.body.…}}; at most 8 KiB'),
  expected: z
    .record(z.string().min(1).max(200), ExpectedValue)
    .refine(
      (e) => {
        const n = Object.keys(e).length;
        return n >= 1 && n <= EVAL_SUITE_LIMITS.expectedFields;
      },
      `1 to ${String(EVAL_SUITE_LIMITS.expectedFields)} fields`,
    )
    .describe(
      'Output fields and the values a pass must have; each a property output_schema declares',
    ),
});

/** `POST /ai/eval-suites/{name}`: save the next version. */
export const EvalSuiteSave = z
  .strictObject({
    expectedVersion: z
      .int()
      .min(0)
      .max(1000)
      .describe('The newest version this save was based on; 0 for a new suite'),
    prompt: z
      .union([
        z
          .string()
          .min(1)
          .refine((p) => utf8Bytes(p) <= EVAL_SUITE_LIMITS.promptBytes, 'at most 32 KiB'),
        z.strictObject({
          $prompt: z
            .string()
            .regex(/^[0-9a-f]{64}$/, 'a lowercase hex sha256')
            .describe('A prompt registry version; its text is frozen into the suite version'),
        }),
      ])
      .describe(
        'The template an ai node takes, or {"$prompt": "<sha256>"} with RELAY_PROMPT_REGISTRY on; a case\'s input fills {{trigger.body.…}}',
      ),
    output_schema: JsonObject.describe(
      "JSON Schema the answer must match, compiled the way an ai node's is; over 16 KiB is 422 invalid_output_schema",
    ),
    model: z
      .string()
      .min(1)
      .max(200)
      .nullable()
      .describe("The model to run on; null for the worker's default"),
    cases: z.array(EvalCase).min(1).max(EVAL_SUITE_LIMITS.cases),
  })
  .superRefine((body, ctx) => {
    const seen = new Set<string>();
    body.cases.forEach((c, i) => {
      if (seen.has(c.id)) {
        ctx.addIssue({ code: 'custom', path: ['cases', i, 'id'], message: 'duplicate case id' });
      }
      seen.add(c.id);
      if (utf8Bytes(JSON.stringify(c.input)) > EVAL_SUITE_LIMITS.caseInputBytes) {
        ctx.addIssue({ code: 'custom', path: ['cases', i, 'input'], message: 'at most 8 KiB' });
      }
    });
    if (holdsUnstorable(body)) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message: 'a NUL character or an unpaired surrogate can not be stored',
      });
    }
  });

/** One version without its prompt, schema or cases. */
export const EvalSuiteSummary = z.strictObject({
  name: EvalSuiteName,
  version: z.int().min(1),
  model: z.string().nullable(),
  case_count: z.int().min(1),
  created_by: z.string().nullable().describe('The user or key id; null for the demo token'),
  created_at: Timestamp,
});

export const EvalSuite = EvalSuiteSummary.extend({
  prompt: z.string(),
  prompt_sha256: z
    .string()
    .describe('The sha256 of the prompt text: what {"$prompt": hash} names in the registry'),
  output_schema: JsonObject,
  cases: z.array(EvalCase),
});

export const EvalSuiteList = z.strictObject({ suites: z.array(EvalSuiteSummary) });
export const EvalSuiteVersions = z.strictObject({ versions: z.array(EvalSuiteSummary) });

export const EvalSuiteParams = z.strictObject({ name: EvalSuiteName });
export const EvalSuiteVersionParams = z.strictObject({
  name: EvalSuiteName,
  version: QueryInt.pipe(z.int().min(1).max(1000)),
});

// The gateway's route alias rule, as AiDefaultRoute names it.
const RouteName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

/** `POST /ai/eval-suites/{name}/runs`: which version to run; the newest when left out. */
export const EvalRunStart = z.strictObject({
  version: z.int().min(1).max(1000).optional(),
  route: RouteName.optional().describe(
    "A live route of the workspace's gateway to call instead of the suite's model",
  ),
  route_version: z
    .int()
    .min(1)
    .max(9999)
    .optional()
    .describe("The route's version to call; left out, the first answer pins one"),
});

export const EvalRunState = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']);

export const EvalRun = z.strictObject({
  id: z.string().regex(/^evr_[0-9a-f-]{36}$/),
  suite: EvalSuiteName,
  suite_version: z.int().min(1),
  model: z.string().nullable(),
  state: EvalRunState,
  cases_total: z.int().min(1),
  error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
  created_by: z.string().nullable(),
  created_at: Timestamp,
  started_at: Timestamp.nullable(),
  finished_at: Timestamp.nullable(),
  scheduled_for: Timestamp.nullable().describe(
    'The schedule occurrence the run fired for; null when started by hand',
  ),
  route: RouteName.nullable().describe('The route the run calls instead of a model; null for none'),
  route_version: z
    .int()
    .min(1)
    .nullable()
    .describe('The route version every case calls; null until the first answer pins one'),
});

const Micros = z.string().regex(/^\d{1,30}$/);

export const EvalCaseResult = z.strictObject({
  case_id: z.string(),
  outcome: z.enum(['pass', 'fail', 'error']),
  output: z.unknown().describe('The answer that validated; null when none did'),
  mismatched: z.array(z.string()).describe('Expected fields the answer got wrong'),
  error_code: z.string().nullable(),
  model: z.string().nullable().describe('The model that answered'),
  prompt_tokens: z.int().min(0),
  completion_tokens: z.int().min(0),
  cost_micros: Micros.nullable().describe('Null when the model has no price'),
  latency_ms: z.int().min(0).nullable(),
});

export const EvalRunSummary = z.strictObject({
  total: z.int().min(1),
  done: z.int().min(0),
  passed: z.int().min(0),
  failed: z.int().min(0),
  errored: z.int().min(0),
  pass_rate: z.number().min(0).max(1).nullable(),
  confusion: z
    .array(
      z.strictObject({
        field: z.string(),
        labels: z
          .array(z.string().nullable())
          .describe('The enum values as JSON text, then null for an answer outside it'),
        counts: z
          .array(z.array(z.int().min(0)))
          .describe('counts[expected][answered], indexed like labels'),
      }),
    )
    .describe('One matrix per expected field whose output_schema property has an enum'),
  tokens: z.strictObject({ prompt: z.int().min(0), completion: z.int().min(0) }),
  cost_micros: Micros,
  unpriced: z.int().min(0),
  latency_ms: z
    .strictObject({ p50: z.int().min(0), p95: z.int().min(0) })
    .nullable()
    .describe('Over the cases that called the model; null with none'),
});

export const EvalRunDetail = EvalRun.extend({
  summary: EvalRunSummary,
  results: z.array(EvalCaseResult),
});

export const EvalRunList = z.strictObject({
  runs: z.array(EvalRun),
  next_cursor: z.string().nullable().describe('Pass back as cursor; null on the last page'),
});

/** `PUT /ai/eval-suites/{name}/schedule` (REQ-500): a cron read the way a schedule trigger's is. */
export const EvalScheduleSave = z.strictObject({
  cron: z.string().min(9).max(200).describe('Five fields, as a schedule trigger takes'),
  timezone: z.string().min(1).max(64).optional().describe('An IANA zone; UTC when left out'),
  paused: z.boolean().optional().describe('Saved paused; false when left out'),
});

export const EvalSchedule = z.strictObject({
  suite: EvalSuiteName,
  cron: z.string(),
  timezone: z.string(),
  paused: z.boolean(),
  next_fire_at: Timestamp.nullable().describe('Null when paused or when the cron has no more'),
  last_fired_at: Timestamp.nullable(),
  last_run_id: z.string().nullable(),
  created_by: z.string().nullable(),
  updated_at: Timestamp,
});
/** `GET /ai/eval-runs/{id}/compare?against=` (REQ-501): the run to compare with. */
export const EvalRunCompareQuery = z.strictObject({
  against: z.string().min(1).max(64).describe('The earlier run, read as the baseline'),
});

const CaseSide = z.strictObject({
  outcome: z.enum(['pass', 'fail', 'error']),
  output: z.unknown(),
  mismatched: z.array(z.string()),
  error_code: z.string().nullable(),
});

export const EvalCaseChange = z.strictObject({
  case_id: z.string(),
  change: z
    .enum(['fixed', 'broke', 'answer_changed'])
    .describe(
      'fixed: passes now and did not; broke: passed and does not now; answer_changed: same pass or not, different answer or outcome',
    ),
  base: CaseSide,
  head: CaseSide,
});

export const EvalRunComparison = z.strictObject({
  base: EvalRun.describe('The run named by `against`'),
  head: EvalRun.describe('The run in the path'),
  pass_rate: z
    .strictObject({
      base: z.number().min(0).max(1).nullable(),
      head: z.number().min(0).max(1).nullable(),
      delta: z.number().min(-1).max(1).nullable().describe('head minus base; null if either is'),
    })
    .describe('Over the cases both runs scored, so a missing case moves neither side'),
  counts: z.strictObject({
    compared: z.int().min(0),
    fixed: z.int().min(0),
    broke: z.int().min(0),
    answer_changed: z.int().min(0),
    unchanged: z.int().min(0),
  }),
  changes: z.array(EvalCaseChange).describe("In the head run's case order"),
  only_in_base: z.array(z.string()).describe('Case ids scored by the base run only'),
  only_in_head: z.array(z.string()).describe('Case ids scored by the head run only'),
});

export const EvalRunParams = z.strictObject({ id: z.string().min(1).max(64) });
export const EvalRunListQuery = z.strictObject({
  suite: EvalSuiteName.optional(),
  cursor: z
    .string()
    .min(1)
    .max(400)
    .optional()
    .describe("The previous page's next_cursor, with the same suite; opaque"),
});

export type EvalRunStart = z.infer<typeof EvalRunStart>;
export type EvalRun = z.infer<typeof EvalRun>;
export type EvalCaseResult = z.infer<typeof EvalCaseResult>;
export type EvalRunSummary = z.infer<typeof EvalRunSummary>;
export type EvalRunDetail = z.infer<typeof EvalRunDetail>;
export type EvalRunList = z.infer<typeof EvalRunList>;
export type EvalScheduleSave = z.infer<typeof EvalScheduleSave>;
export type EvalSchedule = z.infer<typeof EvalSchedule>;
export type EvalRunParams = z.infer<typeof EvalRunParams>;
export type EvalRunCompareQuery = z.infer<typeof EvalRunCompareQuery>;
export type EvalCaseChange = z.infer<typeof EvalCaseChange>;
export type EvalRunComparison = z.infer<typeof EvalRunComparison>;
export type EvalRunListQuery = z.infer<typeof EvalRunListQuery>;
export type EvalCase = z.infer<typeof EvalCase>;
export type EvalSuiteSave = z.infer<typeof EvalSuiteSave>;
export type EvalSuiteSummary = z.infer<typeof EvalSuiteSummary>;
export type EvalSuite = z.infer<typeof EvalSuite>;
export type EvalSuiteList = z.infer<typeof EvalSuiteList>;
export type EvalSuiteVersions = z.infer<typeof EvalSuiteVersions>;
export type EvalSuiteParams = z.infer<typeof EvalSuiteParams>;
export type EvalSuiteVersionParams = z.infer<typeof EvalSuiteVersionParams>;
