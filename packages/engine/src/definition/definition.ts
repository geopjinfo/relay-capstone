import { z } from 'zod';
import { toParseIssues, type ParseIssue } from '../parse-issues.js';
import { INPUT_GUARD_POLICIES } from '../guard/input-guard.js';
import {
  INPUT_SCHEMA_MAX_BYTES,
  jsonBytesUpTo,
  jsonDepthWithin,
  USAGE_EXAMPLE_MAX_BYTES,
  USAGE_JSON_MAX_DEPTH,
} from '../schema/json-schema.js';

// Shape only (CODING_STANDARDS §7). Node types, trigger types, required params and
// references are publish validation's job, so each keeps its own error code (REQ-003).
// Objects are strict and nothing has a default, so a parsed definition equals its input.
// Types, refs and params are loose here on purpose: an empty type, an empty ref, a missing
// params object or an empty node list must still reach validate and get its own code.
const nodeRef = z.string();
const edge = nodeRef.nullable().optional();

const triggerSchema = z.strictObject({
  type: z.string(),
  secret: z.string().optional(),
  cron: z.string().optional(),
  // v2 (REQ-224, D-312): the secrets-store name whose two newest active versions sign webhooks
  // (Standard Webhooks), and whether a repeated `webhook-id` replays the first run.
  signing_secret: z.string().optional(),
  dedupe: z.boolean().optional(),
  // v2 (REQ-469, D-1540): who signs: Standard Webhooks (the default) or a vendor's own scheme.
  signature_scheme: z.string().optional(),
  // v2 (REQ-233, D-325): a schedule's zone, overlap policy and catch-up policy.
  timezone: z.string().optional(),
  overlap: z.string().optional(),
  catch_up: z.string().optional(),
  // v2 (REQ-265, D-404): `high` or `normal`; high runs get a run_at credit in the queue.
  priority: z.string().optional(),
  // v2 (REQ-264, D-1694): at most `limit` runs sharing `key` hold a lease at once.
  concurrency: z.strictObject({ key: z.string(), limit: z.number() }).optional(),
  // v2 (REQ-266, D-1697): at most `limit` runs sharing `key` start per window.
  throttle: z
    .strictObject({ key: z.string(), limit: z.number(), period_seconds: z.number() })
    .optional(),
});

const limitsSchema = z.strictObject({
  max_steps: z.int().positive(),
  timeout_seconds: z.int().positive().optional(),
  max_ai_tokens: z.int().nonnegative().optional(),
});

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// z.record would silently drop an own `__proto__` key, changing the definition; reject it instead.
const paramsSchema = z
  .custom<Record<string, unknown>>(isJsonObject, { error: 'params must be an object' })
  .refine((p) => !Object.hasOwn(p, '__proto__'), { error: 'params must not have a __proto__ key' });

// v2 (REQ-620): how a caller decides to use this workflow and what to send it. Shape only here;
// whether the flag allows it, whether input_schema compiles and whether the examples fit it are
// publish's checks, each with its own code.
const usageExampleSchema = z.strictObject({
  name: z.string().min(1).max(100),
  input: paramsSchema
    .refine((v) => jsonBytesUpTo(v, USAGE_EXAMPLE_MAX_BYTES) <= USAGE_EXAMPLE_MAX_BYTES, {
      error: `an example input is at most ${String(USAGE_EXAMPLE_MAX_BYTES)} bytes of JSON`,
      abort: true,
    })
    .refine((v) => jsonDepthWithin(v, USAGE_JSON_MAX_DEPTH), {
      error: `an example input is nested more than ${String(USAGE_JSON_MAX_DEPTH)} levels deep`,
    }),
});

const usageSchema = z.strictObject({
  when_to_use: z.string().min(1).max(2000),
  input_schema: paramsSchema
    .refine((v) => jsonBytesUpTo(v, INPUT_SCHEMA_MAX_BYTES) <= INPUT_SCHEMA_MAX_BYTES, {
      error: `input_schema is at most ${String(INPUT_SCHEMA_MAX_BYTES)} bytes of JSON`,
      abort: true,
    })
    .refine((v) => jsonDepthWithin(v, USAGE_JSON_MAX_DEPTH), {
      error: `input_schema is nested more than ${String(USAGE_JSON_MAX_DEPTH)} levels deep`,
    })
    .optional(),
  examples: z.array(usageExampleSchema).max(10).optional(),
  returns: z.string().min(1).max(2000).optional(),
});

// v2 (REQ-238, D-510): the workflow a failed run of this one starts. Shape only here; the flag
// and the no-self, no-chain rules are publish's checks.
export const onFailureSchema = z.strictObject({
  workflow_id: z.string().min(1).max(100),
});

// v2 (REQ-499, D-1195): what the input guard does on this workflow's ai steps. Shape only here;
// whether the flag allows it is publish's check.
const guardsSchema = z.strictObject({
  ai_input: z.enum(INPUT_GUARD_POLICIES),
});

// v2 (REQ-416, D-1640): which of the workspace's AI routes an ai node calls, by node id. Shape
// only here; the flag, the node and the route name are publish's checks.
const aiRoutesSchema = z.record(z.string(), z.string());

const nodeSchema = z.strictObject({
  id: z.string().min(1),
  type: z.string(),
  params: paramsSchema.optional(),
  next: edge,
  on_true: edge,
  on_false: edge,
});

// v2 (REQ-571): what an ai step's prompt masks before it leaves Relay; checked at publish.
const redactionSchema = z.strictObject({
  paths: z.array(z.string()).optional(),
  patterns: z.array(z.string()).optional(),
});

const definitionSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  usage: usageSchema.optional(),
  guards: guardsSchema.optional(),
  trigger: triggerSchema,
  on_failure: onFailureSchema.optional(),
  redaction: redactionSchema.optional(),
  ai_routes: aiRoutesSchema.optional(),
  // v2 (REQ-422): the run's ai steps may ask the gateway's exact-match cache; checked at publish.
  ai_cache: z.literal(true).optional(),
  entry: nodeRef,
  limits: limitsSchema,
  nodes: z.array(nodeSchema),
});

export type TriggerDef = Readonly<z.infer<typeof triggerSchema>>;
export type Limits = Readonly<z.infer<typeof limitsSchema>>;
export type WorkflowUsage = Readonly<z.infer<typeof usageSchema>>;
export type OnFailureDef = Readonly<z.infer<typeof onFailureSchema>>;
export type NodeDef = Readonly<z.infer<typeof nodeSchema>>;
export type WorkflowDefinition = Readonly<
  Omit<z.infer<typeof definitionSchema>, 'trigger' | 'limits' | 'nodes'> & {
    trigger: TriggerDef;
    limits: Limits;
    nodes: readonly NodeDef[];
  }
>;

export type DefinitionParseResult =
  | { readonly ok: true; readonly definition: WorkflowDefinition }
  | { readonly ok: false; readonly issues: readonly ParseIssue[] };

/** Parses an untrusted definition (request body, seed, JSON column) into the seed shape. */
export function parseDefinition(raw: unknown): DefinitionParseResult {
  const parsed = definitionSchema.safeParse(raw);
  return parsed.success
    ? { ok: true, definition: parsed.data }
    : { ok: false, issues: toParseIssues(parsed.error) };
}
