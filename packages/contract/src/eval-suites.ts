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
  input: JsonObject.describe('Fills the prompt as {{input.…}}; at most 8 KiB'),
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
      .string()
      .min(1)
      .refine((p) => utf8Bytes(p) <= EVAL_SUITE_LIMITS.promptBytes, 'at most 32 KiB')
      .describe("The template an ai node takes; a case's input fills {{input.…}}"),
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

export type EvalCase = z.infer<typeof EvalCase>;
export type EvalSuiteSave = z.infer<typeof EvalSuiteSave>;
export type EvalSuiteSummary = z.infer<typeof EvalSuiteSummary>;
export type EvalSuite = z.infer<typeof EvalSuite>;
export type EvalSuiteList = z.infer<typeof EvalSuiteList>;
export type EvalSuiteVersions = z.infer<typeof EvalSuiteVersions>;
export type EvalSuiteParams = z.infer<typeof EvalSuiteParams>;
export type EvalSuiteVersionParams = z.infer<typeof EvalSuiteVersionParams>;
