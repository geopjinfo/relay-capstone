import type { NodeDef, WorkflowDefinition } from '@relay/engine';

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

/** True when no path from the entry reaches an order_action without passing an approval. */
export function approvalDominates(def: WorkflowDefinition): boolean {
  const open = reachable(def, (n) => n.type === 'approval');
  return !def.nodes.some((n) => n.type === 'order_action' && open.has(n.id));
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
