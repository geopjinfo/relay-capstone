import { z } from 'zod';
import { planLimitsSchema } from './plan-limits.js';

/**
 * The org plan's runtime limits as a run carries them (REQ-765, D-2172): stamped on the run when it
 * is created, so the worker enforces them without reading plans. A key the plan doesn't set is
 * left out; a run with none has no stamp at all.
 */
// Not strict: a key a later release stamps is ignored by an older worker mid-deploy.
export const runRuntimeLimitsSchema = z
  .object(
    planLimitsSchema.pick({
      code_step_time_ms: true,
      code_step_memory_bytes: true,
      agent_turns: true,
      extension_nodes: true,
    }).shape,
  )
  .partial();

export type RunRuntimeLimits = z.infer<typeof runRuntimeLimitsSchema>;

/** Why an extension step is refused, or null when the plan lets the org run its type. */
export function extensionRefusal(
  nodeType: string,
  extensionTypes: ReadonlySet<string>,
  limits: RunRuntimeLimits | undefined,
): string | null {
  const allowed = limits?.extension_nodes;
  if (allowed === undefined || allowed === null || !extensionTypes.has(nodeType)) return null;
  return allowed.includes(nodeType) ? null : `The org's plan does not include ${nodeType} steps`;
}

/** The node types in `nodeTypes` that are extension types the plan leaves out, each once. */
export function typesOutsidePlan(
  nodeTypes: readonly string[],
  extensionTypes: ReadonlySet<string>,
  allowed: readonly string[] | null,
): string[] {
  if (allowed === null) return [];
  return [...new Set(nodeTypes)].filter((t) => extensionTypes.has(t) && !allowed.includes(t));
}
