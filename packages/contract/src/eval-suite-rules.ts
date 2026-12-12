/**
 * The eval suite save rules (REQ-283), with no zod: EvalSuiteSave (full Zod) and its console twin
 * in eval-suite-save (Zod Mini) both build from these, so a limit or message changes in one place.
 */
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
export const EVAL_CASE_ID = /^[a-z0-9_.-]{1,64}$/;
export const PROMPT_REF = /^[0-9a-f]{64}$/;

export const EVAL_SUITE_MESSAGES = Object.freeze({
  caseId: '1 to 64 of a-z, 0-9, _, . and -',
  expectedFields: `1 to ${String(EVAL_SUITE_LIMITS.expectedFields)} fields`,
  expectedValue: 'each value is a string, number, boolean or null',
  promptBytes: 'at most 32 KiB',
  promptRef: 'a lowercase hex sha256',
  casesMin: 'at least one case',
  casesMax: `at most ${String(EVAL_SUITE_LIMITS.cases)} cases`,
  caseInputBytes: 'at most 8 KiB',
  duplicateCaseId: 'duplicate case id',
  unstorable: 'a NUL character or an unpaired surrogate can not be stored',
});

export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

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

export interface EvalSuiteIssue {
  path: (string | number)[];
  message: string;
}

/** The whole-body checks both schemas run: duplicate case ids, input size and storability. */
export function evalSuiteIssues(body: {
  cases: readonly { id: string; input: unknown }[];
}): EvalSuiteIssue[] {
  const issues: EvalSuiteIssue[] = [];
  const seen = new Set<string>();
  body.cases.forEach((c, i) => {
    if (seen.has(c.id)) {
      issues.push({ path: ['cases', i, 'id'], message: EVAL_SUITE_MESSAGES.duplicateCaseId });
    }
    seen.add(c.id);
    if (utf8Bytes(JSON.stringify(c.input)) > EVAL_SUITE_LIMITS.caseInputBytes) {
      issues.push({ path: ['cases', i, 'input'], message: EVAL_SUITE_MESSAGES.caseInputBytes });
    }
  });
  if (holdsUnstorable(body)) issues.push({ path: [], message: EVAL_SUITE_MESSAGES.unstorable });
  return issues;
}
