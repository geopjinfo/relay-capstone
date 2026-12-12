import * as z from 'zod/mini';
import {
  EVAL_CASE_ID,
  EVAL_SUITE_LIMITS,
  EVAL_SUITE_MESSAGES as M,
  evalSuiteIssues,
  PROMPT_REF,
  utf8Bytes,
} from './eval-suite-rules.js';
import { isJsonObject } from './json-object.js';

export { EVAL_SUITE_LIMITS, EVAL_SUITE_NAME, utf8Bytes } from './eval-suite-rules.js';

// common.ts's JsonObject, in Mini.
const JsonObjectCheck = z
  .custom<Record<string, unknown>>(isJsonObject, { error: 'must be a JSON object' })
  .check(z.refine((v) => !Object.hasOwn(v, '__proto__'), 'must not have a __proto__ key'));

/**
 * EvalSuiteSave's checks in Zod Mini, so the console can run them under its CSP (D-2976). The
 * api keeps parsing with EvalSuiteSave; both build from eval-suite-rules, and a contract test
 * holds the two to the same issue paths.
 */
export const EvalCaseCheck = z.strictObject({
  id: z.string().check(z.regex(EVAL_CASE_ID, M.caseId)),
  input: JsonObjectCheck,
  expected: z
    .record(
      z.string().check(z.minLength(1), z.maxLength(200)),
      z.union([z.string(), z.number(), z.boolean(), z.null()], { error: M.expectedValue }),
    )
    .check(
      z.refine((e) => {
        const n = Object.keys(e).length;
        return n >= 1 && n <= EVAL_SUITE_LIMITS.expectedFields;
      }, M.expectedFields),
    ),
});

export const EvalSuiteSaveCheck = z
  .strictObject({
    expectedVersion: z.int().check(z.minimum(0), z.maximum(1000)),
    prompt: z.union(
      [
        z.string().check(
          z.minLength(1),
          z.refine((p) => utf8Bytes(p) <= EVAL_SUITE_LIMITS.promptBytes, M.promptBytes),
        ),
        z.strictObject({ $prompt: z.string().check(z.regex(PROMPT_REF, M.promptRef)) }),
      ],
      { error: '1 byte to 32 KiB of text' },
    ),
    output_schema: JsonObjectCheck,
    model: z.nullable(z.string().check(z.minLength(1), z.maxLength(200))),
    cases: z
      .array(EvalCaseCheck)
      .check(z.minLength(1, M.casesMin), z.maxLength(EVAL_SUITE_LIMITS.cases, M.casesMax)),
  })
  .check(
    z.superRefine((body, ctx) => {
      for (const issue of evalSuiteIssues(body)) ctx.addIssue({ code: 'custom', ...issue });
    }),
  );
