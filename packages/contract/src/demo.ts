import { z } from 'zod';
import { JsonObject, Timestamp } from './common.js';
import { RunStatusSchema } from './runs.js';

/**
 * The hosted trial's open api (REQ-486, D-1454). A visitor gets a passwordless token from
 * `POST /demo/visitors` and sends it as `Authorization: Bearer rdv_...` on every other `/demo`
 * route. It starts only the workflows the operator allowed, and reads and decides only the runs
 * it started. The platform never accepts it.
 */
export const DEMO_TOKEN_PREFIX = 'rdv_';
/** `rdv_` and 43 base64url characters (32 random bytes). */
export const DEMO_TOKEN_PATTERN = /^rdv_[A-Za-z0-9_-]{43}$/;

export const DemoVisitor = z.strictObject({
  visitor_id: z.string(),
  /** Shown once; only its hash is kept. */
  token: z.string().regex(DEMO_TOKEN_PATTERN),
  expires_at: Timestamp,
});

export const DemoWorkflow = z.strictObject({
  workflow_id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
});
export const DemoWorkflowList = z.strictObject({ workflows: z.array(DemoWorkflow) });

export const DemoRunRequest = z.strictObject({
  workflow_id: z.string().min(1).max(200),
  input: JsonObject.optional().describe('The run input; an empty object when left out'),
});

export const DemoRunSummary = z.strictObject({
  run_id: z.string(),
  workflow_id: z.string(),
  status: RunStatusSchema,
  created_at: Timestamp,
  finished_at: Timestamp.nullable(),
});
/** The visitor's own runs, newest first, at most `DEMO_RUN_LIST_MAX`. */
export const DemoRunList = z.strictObject({ runs: z.array(DemoRunSummary) });
export const DEMO_RUN_LIST_MAX = 50;

export const DemoRunParams = z.strictObject({ runId: z.string().min(1).max(200) });

export type DemoVisitor = z.infer<typeof DemoVisitor>;
export type DemoWorkflow = z.infer<typeof DemoWorkflow>;
export type DemoWorkflowList = z.infer<typeof DemoWorkflowList>;
export type DemoRunRequest = z.infer<typeof DemoRunRequest>;
export type DemoRunSummary = z.infer<typeof DemoRunSummary>;
export type DemoRunList = z.infer<typeof DemoRunList>;
export type DemoRunParams = z.infer<typeof DemoRunParams>;
