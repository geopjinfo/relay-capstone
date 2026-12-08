import type { WorkflowDefinition } from '@relay/contract';
import { deleteSteps, done, fail, type BranchChoice, type EditResult } from './edits.js';

/**
 * A workflow's `ai_routes` block (REQ-416, D-1640): which workspace route each AI step calls.
 * Publish refuses an entry that names no `ai` step, so every edit here keeps the block to AI
 * steps and drops it once empty.
 */

function withRoutes(
  definition: WorkflowDefinition,
  entries: readonly (readonly [string, string])[],
): WorkflowDefinition {
  const next: WorkflowDefinition = { ...definition };
  delete next.ai_routes;
  if (entries.length > 0) next.ai_routes = Object.fromEntries(entries);
  return next;
}

/** The route an AI step calls, or null when it uses the worker's model. Own keys only. */
export function routeOf(definition: WorkflowDefinition, id: string): string | null {
  const routes = definition.ai_routes;
  if (routes === undefined || !Object.hasOwn(routes, id)) return null;
  return routes[id] ?? null;
}

/** The block without entries for steps that are gone or no longer `ai`; absent when empty. */
export function pruneRoutes(definition: WorkflowDefinition): WorkflowDefinition {
  const routes = definition.ai_routes;
  if (routes === undefined) return definition;
  const ai = new Set(definition.nodes.filter((n) => n.type === 'ai').map((n) => n.id));
  const kept = Object.entries(routes).filter(([id]) => ai.has(id));
  if (kept.length === Object.keys(routes).length) return definition;
  return withRoutes(definition, kept);
}

/** Sends an AI step to a route, or with null back to the worker's model. */
export function setRoute(
  definition: WorkflowDefinition,
  id: string,
  route: string | null,
): EditResult {
  const node = definition.nodes.find((n) => n.id === id);
  if (node === undefined) return fail('unknown_node', `There's no step ${id}.`);
  if (node.type !== 'ai') return fail('invalid_type', 'Only AI steps call a route.');
  const others = Object.entries(definition.ai_routes ?? {}).filter(([key]) => key !== id);
  const entries = route === null ? others : [...others, [id, route] as const];
  return done(withRoutes(definition, entries));
}

/** Deletes steps as `deleteSteps` does, and their routes with them. */
export function deleteRoutedSteps(
  definition: WorkflowDefinition,
  ids: readonly string[],
  choices: Readonly<Record<string, BranchChoice>> = {},
): EditResult {
  const result = deleteSteps(definition, ids, choices);
  return result.ok ? done(pruneRoutes(result.definition)) : result;
}
