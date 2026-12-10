import { z } from 'zod';

// Null means no limit. Zero is a real limit: a plan can switch a resource off.
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().default(null);

/**
 * What a plan allows an org per calendar month or at once (REQ-750, D-2070). Each enforcement
 * point (REQ-752, REQ-743, REQ-756) reads one key; the store keeps only the keys a plan sets.
 */
export const planLimitsSchema = z.strictObject({
  runs_per_month: count,
  steps_per_month: count,
  /** Micro-dollars, the ai_cost_ledger unit. */
  ai_spend_micros_per_month: count,
  members: count,
  workspaces: count,
  workflows: count,
  storage_bytes: count,
  // Same range as a workspace's own run retention (0028).
  retention_days: z.number().int().min(1).max(3650).nullable().default(null),
  running_jobs: count,
  queued_jobs: count,
  // Runtime limits a run carries from its creation (REQ-765); the sandbox's own ceilings bound them.
  code_step_time_ms: z.number().int().min(1).max(60_000).nullable().default(null),
  code_step_memory_bytes: z
    .number()
    .int()
    .min(1024 * 1024)
    .max(1024 * 1024 * 1024)
    .nullable()
    .default(null),
  /** An agent step's turns, and so its tool calls, MCP ones included; the node's own cap still holds. */
  agent_turns: z.number().int().min(1).max(20).nullable().default(null),
  /** The extension node types the org may run; null runs every type the install enables. */
  extension_nodes: z
    .array(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/))
    .max(64)
    .nullable()
    .default(null),
});

export type PlanLimits = z.infer<typeof planLimitsSchema>;
export type PlanLimitKey = keyof PlanLimits;

export const PLAN_LIMIT_KEYS: readonly PlanLimitKey[] = planLimitsSchema.keyof().options;

export interface OrgPlan {
  readonly planKey: string;
  readonly limits: PlanLimits;
}

export const UNLIMITED_PLAN_KEY = 'unlimited';

/** Single mode's plan: one org that owns the install has nothing to be held to. */
export const UNLIMITED_PLAN: OrgPlan = Object.freeze({
  planKey: UNLIMITED_PLAN_KEY,
  limits: Object.freeze(planLimitsSchema.parse({})),
});

/** Parses a stored or submitted limits object; throws a ZodError on anything off-shape. */
export function parsePlanLimits(value: unknown): PlanLimits {
  return planLimitsSchema.parse(value);
}
