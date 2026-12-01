import { z } from 'zod';
import { toParseIssues, type ParseIssue } from '../parse-issues.js';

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
  // v2 (REQ-233, D-325): a schedule's zone, overlap policy and catch-up policy.
  timezone: z.string().optional(),
  overlap: z.string().optional(),
  catch_up: z.string().optional(),
  // v2 (REQ-265, D-404): `high` or `normal`; high runs get a run_at credit in the queue.
  priority: z.string().optional(),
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

const nodeSchema = z.strictObject({
  id: z.string().min(1),
  type: z.string(),
  params: paramsSchema.optional(),
  next: edge,
  on_true: edge,
  on_false: edge,
});

const definitionSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  trigger: triggerSchema,
  entry: nodeRef,
  limits: limitsSchema,
  nodes: z.array(nodeSchema),
});

export type TriggerDef = Readonly<z.infer<typeof triggerSchema>>;
export type Limits = Readonly<z.infer<typeof limitsSchema>>;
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
