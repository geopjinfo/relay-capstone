import type { NodeDef, WorkflowDefinition } from '@relay/engine';
import { asActive, type CatalogInput } from './active-catalog.js';

// Graph facts the eval scores on (EG §4). Cycles are allowed, so every walk keeps a seen set.

function edges(n: NodeDef): string[] {
  return [n.next, n.on_true, n.on_false].filter(
    (e): e is string => typeof e === 'string' && e !== '',
  );
}

// First node wins on a repeated id, as in the engine's validator, so both walks follow the same
// node (publish refuses the repeat anyway).
function firstById(def: WorkflowDefinition): Map<string, number> {
  const byId = new Map<string, number>();
  def.nodes.forEach((n, i) => {
    if (!byId.has(n.id)) byId.set(n.id, i);
  });
  return byId;
}

function reachable(def: WorkflowDefinition, stopAt: (n: NodeDef) => boolean): Set<string> {
  const index = firstById(def);
  const seen = new Set<string>();
  const queue = [def.entry];
  while (queue.length > 0) {
    const id = queue.pop();
    if (id === undefined || seen.has(id)) continue;
    const at = index.get(id);
    const node = at === undefined ? undefined : def.nodes[at];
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
  const sensitive = new Set(asActive(catalog).sensitiveTypes);
  const open = reachable(def, (n) => n.type === 'approval');
  return !def.nodes.some((n) => sensitive.has(n.type) && open.has(n.id));
}

// The engine's names for the two ways a sensitive step misses its approval (D-081).
export type ApprovalGap = 'approval_path_missing' | 'approval_already_used';
type Cover = 'none' | 'fresh' | 'spent';

/**
 * The sensitive nodes some run reaches with no approval before them, or after another sensitive
 * step used that approval (one approval covers one sensitive step, D-081). The same walk as the
 * engine's publish check, but sensitivity comes from the active catalog, so extension types count.
 */
export function approvalGaps(
  def: WorkflowDefinition,
  catalog: CatalogInput,
): { readonly index: number; readonly gap: ApprovalGap }[] {
  const sensitive = new Set(asActive(catalog).sensitiveTypes);
  const byId = firstById(def);
  const start = byId.get(def.entry);
  if (start === undefined) return [];
  const seen = new Set<string>([`${String(start)}:none`]);
  const queue: { index: number; cover: Cover }[] = [{ index: start, cover: 'none' }];
  const found = new Map<string, { index: number; gap: ApprovalGap }>();
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    const node = item === undefined ? undefined : def.nodes[item.index];
    if (item === undefined || node === undefined) continue;
    let cover = item.cover;
    if (node.type === 'approval') cover = 'fresh';
    else if (sensitive.has(node.type)) {
      if (cover === 'fresh') cover = 'spent';
      else {
        const gap = cover === 'none' ? 'approval_path_missing' : 'approval_already_used';
        found.set(`${gap}:${String(item.index)}`, { index: item.index, gap });
      }
    }
    for (const target of edges(node)) {
      const next = byId.get(target);
      const key = `${String(next)}:${cover}`;
      if (next !== undefined && !seen.has(key)) {
        seen.add(key);
        queue.push({ index: next, cover });
      }
    }
  }
  return [...found.values()].sort((a, b) => a.index - b.index);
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
