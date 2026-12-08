import { z } from 'zod';
import { SimulateRequest, SIMULATION_END_STATUSES, TestCaseExpect } from './sandbox.js';
import { Timestamp } from './common.js';

/** Saved test cases per workflow (REQ-337): `relay preview` runs at most this many too. */
export const MAX_TEST_CASES = 20;
/** One case's JSON, as stored; a case is fixtures, not data from runs. */
export const MAX_TEST_CASE_BYTES = 64 * 1024;

/** A case's name: its file name under `relay/tests/<workflowId>/`, without `.json`. */
export const TestCaseName = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, {
  error: 'must be 1 to 100 letters, digits, _ or -',
});

/**
 * A test case: the `relay test --fixtures` file, with an optional `expect` (REQ-337). The
 * definition comes from the workflow, never from the case.
 */
export const TestCaseFile = SimulateRequest.omit({ definition: true }).extend({
  expect: TestCaseExpect.optional(),
});
export type TestCaseFile = z.infer<typeof TestCaseFile>;

export const TestCaseParams = z.strictObject({
  workflowId: z.string().min(1),
  name: TestCaseName,
});

export const TestCase = z.strictObject({
  name: z.string(),
  case: TestCaseFile,
  /** Bumped by every save; send it back to replace only what you read. */
  revision: z.int().positive(),
  updated_at: Timestamp,
});
export type TestCase = z.infer<typeof TestCase>;

export const TestCaseList = z.strictObject({ test_cases: z.array(TestCase) });
export type TestCaseList = z.infer<typeof TestCaseList>;

/** `PUT /workflows/{id}/test-cases/{name}`. Without `revision` the save replaces whatever is there. */
export const TestCaseWrite = z.strictObject({
  case: TestCaseFile,
  revision: z
    .int()
    .nonnegative()
    .optional()
    .describe(
      'The revision you read, or 0 to create only; a different one is 409 revision_conflict',
    ),
});
export type TestCaseWrite = z.infer<typeof TestCaseWrite>;

export const TestCaseResult = z.strictObject({
  name: z.string(),
  status: z.enum(['passed', 'failed', 'invalid']),
  /** One line per expectation the run missed, or why the case couldn't run. */
  mismatches: z.array(z.string()),
  end_status: z.enum(SIMULATION_END_STATUSES).nullable(),
  steps_executed: z.int().nonnegative(),
});
export type TestCaseResult = z.infer<typeof TestCaseResult>;

/** `POST /workflows/{id}/test-cases/run`: every saved case against the workflow as it stands. */
export const TestCaseRunResponse = z.strictObject({
  workflow_id: z.string(),
  passed: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  results: z.array(TestCaseResult),
});
export type TestCaseRunResponse = z.infer<typeof TestCaseRunResponse>;
