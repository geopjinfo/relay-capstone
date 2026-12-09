import { z } from 'zod';
import { JsonObject, QueryInt, REDACTED, Timestamp } from './common.js';
import { ErrorDetail } from './errors.js';

// The seed shape (pack/docs/API_CONTRACT.md, fixed contract 1). Strict like the engine's parser
// (D-050), and loose on types and refs so publish validation can give each problem its own code.
const NodeRef = z.string();
const Edge = NodeRef.nullable().optional();

export const TriggerDefinition = z.strictObject({
  type: z.string(),
  secret: z.string().optional(),
  cron: z.string().optional(),
  /** v2 (REQ-224): a secrets-store name; webhooks must carry a Standard Webhooks signature. */
  signing_secret: z.string().optional(),
  /** v2 (REQ-224): with signing on, a repeated `webhook-id` replays the first run. */
  dedupe: z.boolean().optional(),
  /**
   * v2 (REQ-469): who signs with `signing_secret`: `standard_webhooks` (the default), `github`,
   * `stripe`, `zendesk` or `intercom`. With a vendor scheme X-Relay-Secret is not required.
   */
  signature_scheme: z
    .string()
    .optional()
    .describe(
      "Who signs with signing_secret: standard_webhooks (default), github, stripe, zendesk or intercom. A vendor scheme checks that vendor's signature header instead of X-Relay-Secret.",
    ),
  /** v2 (REQ-233): the IANA zone a schedule's cron is read in; UTC when absent. */
  timezone: z.string().optional(),
  /** v2 (REQ-233): `skip` (default) or `allow` a fire while the previous scheduled run is live. */
  overlap: z.string().optional(),
  /** v2 (REQ-233): `once` (default) fires once for missed occurrences; `none` skips them. */
  catch_up: z.string().optional(),
  /** v2 (REQ-265): `high` runs sort ahead of older due work by RELAY_PRIORITY_OFFSET_SECONDS. */
  priority: z.string().optional(),
  /**
   * v2 (REQ-264): at most `limit` runs sharing `key` hold a worker lease at once. `key` is
   * literal text or `{{trigger.body...}}` paths, read once when the run starts.
   */
  concurrency: z.strictObject({ key: z.string(), limit: z.number() }).optional(),
  /**
   * v2 (REQ-266): at most `limit` runs sharing `key` start per `period_seconds` window; the rest
   * wait in the queue. `key` follows concurrency.key's rules.
   */
  throttle: z
    .strictObject({ key: z.string(), limit: z.number(), period_seconds: z.number() })
    .optional(),
});

export const Limits = z.strictObject({
  max_steps: z.int().positive(),
  timeout_seconds: z.int().positive().optional(),
  max_ai_tokens: z.int().nonnegative().optional(),
});

/** The engine's caps on `usage` (D-360); a test in apps/api keeps the numbers equal. */
export const INPUT_SCHEMA_MAX_BYTES = 8 * 1024;
export const USAGE_EXAMPLE_MAX_BYTES = 16 * 1024;
export const USAGE_JSON_MAX_DEPTH = 64;
/**
 * Same as the engine's jsonBytesUpTo (the api test keeps them in step). Compact JSON size in bytes, counted without recursion so a deeply nested value can't overflow
 * the stack. Stops counting once past `limit` and returns `limit + 1`.
 */
export function jsonBytesUpTo(value: unknown, limit: number): number {
  const enc = new TextEncoder();
  const stack: unknown[] = [value];
  let total = 0;
  while (stack.length > 0 && total <= limit) {
    const v = stack.pop();
    if (v === null || typeof v !== 'object') {
      total += enc.encode(JSON.stringify(v)).length;
    } else if (Array.isArray(v)) {
      total += 2 + Math.max(v.length - 1, 0);
      for (const item of v) stack.push(item);
    } else {
      const entries = Object.entries(v);
      total += 2 + Math.max(entries.length - 1, 0);
      for (const [k, item] of entries) {
        total += enc.encode(JSON.stringify(k)).length + 1;
        stack.push(item);
      }
    }
  }
  return Math.min(total, limit + 1);
}

/**
 * Same as the engine's jsonDepthWithin (the api test keeps them in step). Whether no array or object in `value` sits more than `max` containers deep, checked without
 * recursion. The byte cap alone allows thousands of levels, which overflow JSON.stringify.
 */
export function jsonDepthWithin(value: unknown, max: number): boolean {
  const stack: { readonly v: unknown; readonly depth: number }[] = [{ v: value, depth: 0 }];
  while (stack.length > 0) {
    const top = stack.pop();
    if (top === undefined || top.v === null || typeof top.v !== 'object') continue;
    const depth = top.depth + 1;
    if (depth > max) return false;
    for (const item of Array.isArray(top.v) ? top.v : Object.values(top.v)) {
      stack.push({ v: item, depth });
    }
  }
  return true;
}

/** v2 (REQ-620): one sample `trigger.body`, checked against `input_schema` at publish. */
export const UsageExample = z.strictObject({
  name: z.string().min(1).max(100),
  input: JsonObject.refine(
    (v) => jsonBytesUpTo(v, USAGE_EXAMPLE_MAX_BYTES) <= USAGE_EXAMPLE_MAX_BYTES,
    {
      error: `an example input is at most ${String(USAGE_EXAMPLE_MAX_BYTES)} bytes of JSON`,
      abort: true,
    },
  ).refine((v) => jsonDepthWithin(v, USAGE_JSON_MAX_DEPTH), {
    error: `an example input is nested more than ${String(USAGE_JSON_MAX_DEPTH)} levels deep`,
  }),
});

/**
 * v2 (REQ-620): when a caller should start this workflow and what to send it. Publish refuses it
 * unless RELAY_WORKFLOW_USAGE is on, so a graded definition can't carry it.
 */
export const WorkflowUsage = z.strictObject({
  when_to_use: z
    .string()
    .min(1)
    .max(2000)
    .describe('One paragraph: the situation this workflow is for, and what it is not for'),
  input_schema: JsonObject.refine(
    (v) => jsonBytesUpTo(v, INPUT_SCHEMA_MAX_BYTES) <= INPUT_SCHEMA_MAX_BYTES,
    {
      error: `input_schema is at most ${String(INPUT_SCHEMA_MAX_BYTES)} bytes of JSON`,
      abort: true,
    },
  )
    .refine((v) => jsonDepthWithin(v, USAGE_JSON_MAX_DEPTH), {
      error: `input_schema is nested more than ${String(USAGE_JSON_MAX_DEPTH)} levels deep`,
    })
    .optional()
    .describe(
      'JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema',
    ),
  examples: z
    .array(UsageExample)
    .max(10)
    .optional()
    .describe('Sample inputs; each must match input_schema'),
  returns: z
    .string()
    .min(1)
    .max(2000)
    .optional()
    .describe('What a finished run produces or changes'),
});

export const NodeDefinition = z.strictObject({
  id: z.string().min(1),
  type: z.string(),
  params: JsonObject.optional(),
  next: Edge,
  on_true: Edge,
  on_false: Edge,
});

/** v2 (REQ-238): the workflow a failed run of this one starts; it must have an `on_failure` trigger. */
export const OnFailure = z.strictObject({
  workflow_id: z.string().min(1).max(100),
});

/** v2 (REQ-499): what the input guard does on this workflow's ai steps; needs RELAY_AI_INPUT_GUARD. */
export const WorkflowGuards = z.strictObject({
  ai_input: z
    .enum(['record', 'block', 'require_approval'])
    .describe(
      'record checks and stores a verdict; block also fails a flagged step before the model call; require_approval parks a flagged step until a person approves it',
    ),
});

/** v2 (REQ-571): what an AI step's prompt masks before it leaves Relay. */
export const Redaction = z.strictObject({
  paths: z
    .array(z.string())
    .optional()
    .describe('Template paths (trigger.body.x, nodes.<id>.output.x, * for any one key) to mask'),
  patterns: z
    .array(z.string())
    .optional()
    .describe('Built-in patterns masked in every value an AI prompt reads: email, phone, card'),
});

export const WorkflowDefinition = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  usage: WorkflowUsage.optional(),
  guards: WorkflowGuards.optional().describe("The input guard on this workflow's ai steps"),
  trigger: TriggerDefinition,
  on_failure: OnFailure.optional().describe('The workflow a failed run of this one starts'),
  redaction: Redaction.optional().describe('Masking for AI step prompts (REQ-571)'),
  ai_routes: z
    .record(z.string(), z.string())
    .optional()
    .describe("Which of the workspace's AI routes an ai node calls, by node id (REQ-416)"),
  ai_cache: z
    .literal(true)
    .optional()
    .describe(
      "The run's ai steps may be answered from the gateway's exact-match cache; first calls only, never a repair (REQ-422)",
    ),
  entry: NodeRef,
  limits: Limits,
  nodes: z.array(NodeDefinition),
});

/**
 * A definition as responses carry it: the secret can only be the placeholder, so a mapper that
 * forgets to redact fails serialization with a 500 instead of leaking it (REQ-045).
 */
export const RedactedDefinition = WorkflowDefinition.extend({
  trigger: TriggerDefinition.extend({ secret: z.literal(REDACTED).optional() }),
});

export const WORKFLOW_STATUSES = ['draft', 'published'] as const;
export const WorkflowStatus = z.enum(WORKFLOW_STATUSES);

/** A row of `GET /workflows`: no definition, so no secret to redact (REQ-044 style). */
export const WorkflowSummary = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: WorkflowStatus,
  trigger_type: z.string(),
  created_at: Timestamp,
  updated_at: Timestamp,
  published_at: Timestamp.nullable(),
});

export const WorkflowList = z.array(WorkflowSummary);

/**
 * With `limit` or `cursor` the reply is a `WorkflowPage`; with neither, the v1 list (REQ-225).
 * Not strict: v1 had no query schema here and ignored unknown parameters, and still does.
 */
export const WorkflowListQuery = z.object({
  limit: QueryInt.pipe(z.int().min(1).max(200))
    .optional()
    .describe('Rows per page, 1 to 200; asks for the paged reply'),
  cursor: z.string().min(1).optional().describe("The previous page's next_cursor; opaque"),
});

/** Newest first, like the list. */
export const WorkflowPage = z.strictObject({
  workflows: z.array(WorkflowSummary),
  next_cursor: z.string().nullable().describe('Pass back as cursor; null on the last page'),
});

export const WorkflowListResponse = z.union([WorkflowList, WorkflowPage]);

export const PublishWarning = z.strictObject({
  code: z.string(),
  path: z.string(),
  message: z.string(),
});

/** Where a finding points in the definition (REQ-312): the node it is about and the field. */
const Location = {
  node_id: z
    .string()
    .nullable()
    .describe('The id of the node the path points into; null for trigger, entry and limits'),
  field: z
    .string()
    .nullable()
    .describe('The param, edge or config key the path names; null when it names a whole node'),
};

/** Advice for the author that publish never checks (REQ-573, REQ-312, D-382, D-532). */
export const LintFinding = z.strictObject({
  code: z
    .string()
    .describe(
      'templated_url_origin, template_unresolvable, template_some_paths, template_unknown_field, approval_context_missing, condition_not_numeric, unreachable_node, step_cap_too_low, unprotected_send, mcp_approval_ignored or webhook_replayable',
    ),
  path: z.string(),
  ...Location,
  message: z.string(),
});

/** A publish error with its location (REQ-312); `code`, `path` and `message` are publish's. */
export const ValidateError = ErrorDetail.extend(Location);

/** A publish warning with its location; an approval warning also names a run that reaches it. */
export const ValidateWarning = PublishWarning.extend({
  ...Location,
  path_node_ids: z
    .array(z.string())
    .optional()
    .describe(
      'approval_path_missing and approval_already_used: the shortest such run, entry first',
    ),
});

/**
 * `POST /workflows/validate` (REQ-222, REQ-312): what publish would answer for this definition,
 * without a write. `errors` are publish's 422 details and `warnings` its 200 warnings, in the same
 * order, each with `node_id` and `field` added. `lint` is advice publish never runs (REQ-573), so
 * it never changes `valid`.
 */
export const ValidateResponse = z.strictObject({
  valid: z.boolean(),
  errors: z.array(ValidateError),
  warnings: z.array(ValidateWarning),
  lint: z.array(LintFinding),
});
export type ValidateResponse = z.infer<typeof ValidateResponse>;

/**
 * One row of `GET /catalog/workflows` (REQ-621): a published workflow as its serving version
 * defines it, with what a caller needs to pick it and build its input. No secret, no node list.
 */
export const DiscoveredWorkflow = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  version: z.int().positive().describe('The serving version these fields come from'),
  trigger: z.strictObject({
    type: z.string(),
    path: z
      .string()
      .nullable()
      .describe('Where to start a run: /hooks/{id} or /workflows/{id}/trigger; null for schedules'),
  }),
  usage: WorkflowUsage.nullable().describe('The usage block, or null when the workflow has none'),
  needs_approval: z.boolean().describe('A run can wait in waiting_approval for a person'),
  side_effects: z
    .array(z.string())
    .describe('Node types that change something outside Relay, sorted, each once'),
  ai_steps: z.int().nonnegative().describe('How many AI nodes the definition has'),
});
export type DiscoveredWorkflow = z.infer<typeof DiscoveredWorkflow>;

export const DiscoveryPage = z.strictObject({
  workflows: z.array(DiscoveredWorkflow),
  next_cursor: z.string().nullable().describe('Pass back as cursor; null on the last page'),
});
export type DiscoveryPage = z.infer<typeof DiscoveryPage>;

/** `GET /workflows/{id}`, create, update and publish. `definition.trigger.secret` is redacted. */
export const Workflow = WorkflowSummary.extend({
  definition: RedactedDefinition,
  /** Publish only: the non-blocking findings, such as a sensitive node with no approval before it. */
  warnings: z.array(PublishWarning).optional(),
});

export const WorkflowParams = z.strictObject({ workflowId: z.string().min(1) });

/** `POST /workflows/{id}/trigger`: the envelope is strict, `input` is any object (REQ-071). */
export const TriggerRequest = z.strictObject({ input: JsonObject });

/** `POST /hooks/{workflowId}`: the whole body is `{{trigger.body}}`, any JSON object. */
export const WebhookBody = JsonObject;

/** Both triggers answer 202 with the queued run (AC §2). */
export const TriggerResponse = z.strictObject({
  run_id: z.string(),
  status: z.literal('queued'),
});

export type TriggerDefinition = z.infer<typeof TriggerDefinition>;
export type Limits = z.infer<typeof Limits>;
export type WorkflowUsage = z.infer<typeof WorkflowUsage>;
export type UsageExample = z.infer<typeof UsageExample>;
export type RedactedDefinition = z.infer<typeof RedactedDefinition>;
export type WorkflowList = z.infer<typeof WorkflowList>;
export type WorkflowListQuery = z.infer<typeof WorkflowListQuery>;
export type WorkflowPage = z.infer<typeof WorkflowPage>;
export type WorkflowParams = z.infer<typeof WorkflowParams>;
export type WebhookBody = z.infer<typeof WebhookBody>;
export type NodeDefinition = z.infer<typeof NodeDefinition>;
export type WorkflowDefinition = z.infer<typeof WorkflowDefinition>;
export type WorkflowStatus = z.infer<typeof WorkflowStatus>;
export type WorkflowSummary = z.infer<typeof WorkflowSummary>;
export type Workflow = z.infer<typeof Workflow>;
export type PublishWarning = z.infer<typeof PublishWarning>;
export type TriggerRequest = z.infer<typeof TriggerRequest>;
export type TriggerResponse = z.infer<typeof TriggerResponse>;
