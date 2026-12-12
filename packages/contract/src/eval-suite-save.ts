import * as z from 'zod/mini';
import { isJsonObject } from './json-object.js';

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

export const EVAL_SUITE_NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

const JsonObjectCheck = z.custom<Record<string, unknown>>(
  (v) => isJsonObject(v) && !Object.hasOwn(v, '__proto__'),
  { error: 'must be a JSON object' },
);

/**
 * EvalSuiteSave's checks in Zod Mini, so the console can run them under its CSP (D-2976). The
 * api keeps parsing with EvalSuiteSave; a contract test holds the two to the same issue paths.
 * The NUL and lone-surrogate check stays the api's: it answers 400.
 */
export const EvalCaseCheck = z.strictObject({
  id: z.string().check(z.regex(/^[a-z0-9_.-]{1,64}$/, '1 to 64 of a-z, 0-9, _, . and -')),
  input: JsonObjectCheck,
  expected: z
    .record(
      z.string().check(z.minLength(1), z.maxLength(200)),
      z.union([z.string(), z.number(), z.boolean(), z.null()], {
        error: 'each value is a string, number, boolean or null',
      }),
    )
    .check(
      z.refine(
        (e) => {
          const n = Object.keys(e).length;
          return n >= 1 && n <= EVAL_SUITE_LIMITS.expectedFields;
        },
        `1 to ${String(EVAL_SUITE_LIMITS.expectedFields)} fields`,
      ),
    ),
});

export const EvalSuiteSaveCheck = z
  .strictObject({
    expectedVersion: z.int().check(z.minimum(0), z.maximum(1000)),
    prompt: z.union(
      [
        z.string().check(
          z.minLength(1),
          z.refine((p) => utf8Bytes(p) <= EVAL_SUITE_LIMITS.promptBytes, 'at most 32 KiB'),
        ),
        z.strictObject({ $prompt: z.string().check(z.regex(/^[0-9a-f]{64}$/)) }),
      ],
      { error: '1 byte to 32 KiB of text' },
    ),
    output_schema: JsonObjectCheck,
    model: z.nullable(z.string().check(z.minLength(1), z.maxLength(200))),
    cases: z
      .array(EvalCaseCheck)
      .check(
        z.minLength(1, 'at least one case'),
        z.maxLength(EVAL_SUITE_LIMITS.cases, `at most ${String(EVAL_SUITE_LIMITS.cases)} cases`),
      ),
  })
  .check(
    z.superRefine((body, ctx) => {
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
    }),
  );
