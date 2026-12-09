import { z } from 'zod';
import { JsonObject, Timestamp } from './common.js';
import { RunStatusSchema } from './runs.js';
import { WorkflowDefinition } from './workflows.js';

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

/**
 * The add-ons on the trial (REQ-653): the NL compiler and a gateway chat, each paid for by the
 * caller's own model key, sent in `PROVIDER_KEY_HEADER` and kept by nothing on the server.
 */
export const PROVIDER_KEY_HEADER = 'x-relay-provider-key';
/** `provider/model` from `GET /demo/addons`; the server's first model when left out. */
export const PROVIDER_MODEL_HEADER = 'x-relay-provider-model';
export const ADDON_PROMPT_MAX = 2_000;
const AddonModel = z
  .string()
  .regex(/^[A-Za-z0-9_.-]{1,40}\/[A-Za-z0-9_.:/-]{1,100}$/, 'must be provider/model');

export const DemoAddons = z.strictObject({
  /** What a visitor may pick, as `provider/model`; the first is the default. */
  models: z.array(z.string()).min(1),
  compiler: z.boolean(),
  gateway: z.boolean(),
  prompt_max: z.int().positive(),
  calls_per_hour: z.int().positive(),
});

export const DemoCompileRequest = z.strictObject({
  description: z.string().trim().min(1).max(ADDON_PROMPT_MAX),
  model: AddonModel,
});
/** A compiled draft, returned and never saved; or the compiler's refusal. */
export const DemoCompileResponse = z.union([
  z.strictObject({
    definition: WorkflowDefinition,
    explanation: z.string(),
    warnings: z.array(z.string()),
    questions: z.array(z.string()).optional(),
  }),
  z.strictObject({
    refusal: z.strictObject({
      reason: z.string(),
      missing_capabilities: z.array(z.string()),
    }),
  }),
]);

export const DemoChatRequest = z.strictObject({
  prompt: z.string().trim().min(1).max(ADDON_PROMPT_MAX),
  model: AddonModel,
});
/** One answer through the gateway, with what the gateway said about the call. */
export const DemoChatResponse = z.strictObject({
  answer: z.string(),
  provider: z.string().nullable(),
  model: z.string(),
  cost_usd: z.string().nullable(),
  latency_ms: z.int().min(0),
  prompt_tokens: z.int().min(0).nullable(),
  completion_tokens: z.int().min(0).nullable(),
});

export type DemoAddons = z.infer<typeof DemoAddons>;
export type DemoCompileRequest = z.infer<typeof DemoCompileRequest>;
export type DemoCompileResponse = z.infer<typeof DemoCompileResponse>;
export type DemoChatRequest = z.infer<typeof DemoChatRequest>;
export type DemoChatResponse = z.infer<typeof DemoChatResponse>;
export type DemoVisitor = z.infer<typeof DemoVisitor>;
export type DemoWorkflow = z.infer<typeof DemoWorkflow>;
export type DemoWorkflowList = z.infer<typeof DemoWorkflowList>;
export type DemoRunRequest = z.infer<typeof DemoRunRequest>;
export type DemoRunSummary = z.infer<typeof DemoRunSummary>;
export type DemoRunList = z.infer<typeof DemoRunList>;
export type DemoRunParams = z.infer<typeof DemoRunParams>;
