import type { NodeDef, WorkflowDefinition } from '@relay/engine';
import { asActive, type CatalogInput } from './active-catalog.js';

// Graph facts the eval scores on (EG §4). Cycles are allowed, so every walk keeps a seen set.

function edges(n: NodeDef): string[] {
  return [n.next, n.on_true, n.on_false].filter(
    (e): e is string => typeof e === 'string' && e !== '',
  );
}

function reachable(def: WorkflowDefinition, stopAt: (n: NodeDef) => boolean): Set<string> {
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const queue = [def.entry];
  while (queue.length > 0) {
    const id = queue.pop();
    if (id === undefined || seen.has(id)) continue;
    const node = byId.get(id);
    if (node === undefined) continue;
    seen.add(id);
    if (stopAt(node)) continue;
    queue.push(...edges(node));
  }
  return seen;
}

/**
 * True when no path from the entry reaches a node whose catalog spec requires approval without
 * passing an approval first. A type the catalog doesn't know isn't sensitive here; publish
 * validation refuses it (REQ-560).
 */
export function approvalDominates(def: WorkflowDefinition, catalog: CatalogInput): boolean {
  return ungatedSensitive(def, catalog).length === 0;
}

/** Indexes of the sensitive nodes some path from the entry reaches with no approval before them. */
export function ungatedSensitive(def: WorkflowDefinition, catalog: CatalogInput): number[] {
  const sensitive = new Set(asActive(catalog).sensitiveTypes);
  const open = reachable(def, (n) => n.type === 'approval');
  return def.nodes.flatMap((n, i) => (sensitive.has(n.type) && open.has(n.id) ? [i] : []));
}

/**
 * A reachable condition whose two branches go different ways. A branch may be null, which ends
 * the run (nl_008: "a branch where one path simply ends"); a named branch must be a node.
 */
export function hasLiveBranching(def: WorkflowDefinition): boolean {
  const ids = new Set(def.nodes.map((n) => n.id));
  const live = reachable(def, () => false);
  const ok = (edge: string | null | undefined): boolean =>
    edge === null || (typeof edge === 'string' && ids.has(edge));
  return def.nodes.some(
    (n) =>
      n.type === 'condition' &&
      live.has(n.id) &&
      ok(n.on_true) &&
      ok(n.on_false) &&
      n.on_true !== n.on_false,
  );
}
