import type { WorkflowDefinition } from '@relay/contract';
import { done, fail, freeId, linksOf, type EditResult, type NodeDef } from './edits.js';

/**
 * AND/OR groups of conditions (REQ-320, D-2942). A group is stored as nothing but its chain of
 * condition steps: AND chains each step's Yes into the next and shares one No; OR chains each No
 * into the next and shares one Yes. The engine runs it as it runs any condition, and the builder
 * reads the group back from that shape, so the definition, the sidecar and the api are unchanged.
 */

export type Join = 'and' | 'or';

export interface ConditionGroup {
  /** null for a condition on its own. */
  readonly join: Join | null;
  /** The chain's steps in run order. */
  readonly ids: readonly string[];
}

const isCond = (n: NodeDef | undefined): n is NodeDef => n?.type === 'condition';

// How many ways into a step: the entry and every link that points at it.
function waysIn(definition: WorkflowDefinition, id: string): number {
  let count = definition.entry === id ? 1 : 0;
  for (const n of definition.nodes) count += linksOf(n).filter((l) => l.target === id).length;
  return count;
}

// The join that links `from` to the condition its chain goes on to, or null when it doesn't.
function linkJoin(definition: WorkflowDefinition, from: NodeDef, to: NodeDef): Join | null {
  if (!isCond(from) || !isCond(to) || from.on_true === from.on_false) return null;
  if (waysIn(definition, to.id) !== 1) return null;
  if (from.on_true === to.id && (from.on_false ?? null) === (to.on_false ?? null)) return 'and';
  if (from.on_false === to.id && (from.on_true ?? null) === (to.on_true ?? null)) return 'or';
  return null;
}

/** The group a condition belongs to, read from the shape of the definition around it. */
export function conditionGroupOf(definition: WorkflowDefinition, id: string): ConditionGroup {
  const byId = new Map(definition.nodes.map((n) => [n.id, n]));
  const start = byId.get(id);
  if (!isCond(start)) return { join: null, ids: [id] };
  const seen = new Set([id]);
  let join: Join | null = null;
  const ids = [id];
  // Back to the head: the one step that points here, when it links with the same join.
  for (let at = start; ;) {
    // Only ports the step's type has: any node may carry a stale on_true the engine never runs.
    const prev = definition.nodes.find((n) => linksOf(n).some((l) => l.target === at.id));
    const j = prev === undefined || seen.has(prev.id) ? null : linkJoin(definition, prev, at);
    if (prev === undefined || j === null || (join !== null && j !== join)) break;
    join = j;
    seen.add(prev.id);
    ids.unshift(prev.id);
    at = prev;
  }
  // On to the tail, along the port the join chains through.
  for (let at = start; ;) {
    const nextId = join === 'or' ? at.on_false : join === 'and' ? at.on_true : null;
    const candidates = nextId == null ? [at.on_true, at.on_false] : [nextId];
    const next = candidates
      .map((t) => (t == null ? undefined : byId.get(t)))
      .find((n) => n !== undefined && !seen.has(n.id) && linkJoin(definition, at, n) !== null);
    if (next === undefined) break;
    join = linkJoin(definition, at, next);
    seen.add(next.id);
    ids.push(next.id);
    at = next;
  }
  return { join, ids };
}

/** A new condition at the end of the step's group, joined by `join`; one step in the definition. */
export function addToGroup(
  definition: WorkflowDefinition,
  id: string,
  join: Join,
): EditResult & { readonly id?: string } {
  if (!isCond(definition.nodes.find((n) => n.id === id))) {
    return fail('unknown_node', `There's no condition ${id}.`);
  }
  const group = conditionGroupOf(definition, id);
  if (group.join !== null && group.join !== join) {
    return fail('invalid_type', `This is an ${group.join.toUpperCase()} group; add the same kind.`);
  }
  const lastId = group.ids.at(-1) ?? id;
  const last = definition.nodes.find((n) => n.id === lastId);
  if (last === undefined) return fail('unknown_node', `There's no condition ${lastId}.`);
  const added = freeId(definition, 'condition');
  const node: NodeDef = {
    id: added,
    type: 'condition',
    on_true: last.on_true ?? null,
    on_false: last.on_false ?? null,
  };
  const port = join === 'and' ? 'on_true' : 'on_false';
  const nodes = definition.nodes.map((n) => (n.id === lastId ? { ...n, [port]: added } : n));
  return { ...done({ ...definition, nodes: [...nodes, node] }), id: added };
}

/** A group's step cost in words: each condition the run checks is one step against max_steps. */
export function groupCost(group: ConditionGroup, maxSteps: number): string {
  const n = group.ids.length;
  const cost = `A run spends 1 to ${String(n)} steps here, of the ${String(maxSteps)} it may take (max_steps).`;
  return n > maxSteps ? `${cost} A run can stop at the cap here.` : cost;
}
