import { isNodeType, type Catalog } from '../catalog/catalog.js';
import type { NodeDef, WorkflowDefinition } from '../definition/definition.js';

const EDGE_KEYS = ['next', 'on_true', 'on_false'] as const;

/**
 * A definition's nodes as a graph of indexes, read the way publish reads it: an id names its first
 * node, an edge to an unknown id goes nowhere, and a null or missing edge ends the run.
 */
export interface DefinitionGraph {
  readonly entry: number | undefined;
  readonly byId: ReadonlyMap<string, number>;
  /** Successor indexes per node, without duplicates. */
  readonly next: readonly (readonly number[])[];
  /** Whether some outgoing edge of the node ends the run. */
  readonly ends: readonly boolean[];
}

function edgeTargets(node: NodeDef): (string | null)[] {
  const out: (string | null)[] = [];
  for (const key of EDGE_KEYS) {
    const target = node[key];
    if (target !== undefined) out.push(target);
  }
  return out;
}

export function buildGraph(def: WorkflowDefinition): DefinitionGraph {
  const byId = new Map<string, number>();
  def.nodes.forEach((node, index) => {
    if (!byId.has(node.id)) byId.set(node.id, index);
  });
  const next = def.nodes.map((node) => {
    const targets = new Set<number>();
    for (const t of edgeTargets(node)) {
      const i = t === null ? undefined : byId.get(t);
      if (i !== undefined) targets.add(i);
    }
    return [...targets];
  });
  // A node with no edge at all (a non-branching node missing `next`) ends too: the planner stops.
  const ends = def.nodes.map((node) => {
    const targets = edgeTargets(node);
    return targets.length === 0 || targets.some((t) => t === null);
  });
  return { entry: byId.get(def.entry), byId, next, ends };
}

/** Indexes reachable from `from` by one or more edges (or from entry, counting entry itself). */
export function reachableFrom(
  graph: DefinitionGraph,
  from: number,
  includeSelf: boolean,
): Set<number> {
  const seen = new Set<number>(includeSelf ? [from] : []);
  const queue = [...(graph.next[from] ?? [])];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    if (n === undefined || seen.has(n)) continue;
    seen.add(n);
    queue.push(...(graph.next[n] ?? []));
  }
  return seen;
}

/** Indexes a run can reach from entry before it first arrives at `avoid` (never `avoid` itself). */
export function reachableAvoiding(graph: DefinitionGraph, avoid: number): Set<number> {
  const seen = new Set<number>();
  if (graph.entry === undefined || graph.entry === avoid) return seen;
  const queue = [graph.entry];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    if (n === undefined || n === avoid || seen.has(n)) continue;
    seen.add(n);
    queue.push(...(graph.next[n] ?? []));
  }
  return seen;
}

/**
 * Dominators over the nodes reachable from entry (cycles allowed): `X ∈ dom(U)` when every path
 * from entry to U passes X. The iterative set form is fine at workflow sizes.
 */
export function dominators(graph: DefinitionGraph): ReadonlyMap<number, ReadonlySet<number>> {
  const out = new Map<number, Set<number>>();
  if (graph.entry === undefined) return out;
  const reach = reachableFrom(graph, graph.entry, true);
  const preds = new Map<number, number[]>();
  for (const n of reach) {
    for (const s of graph.next[n] ?? []) preds.set(s, [...(preds.get(s) ?? []), n]);
  }
  for (const n of reach) out.set(n, n === graph.entry ? new Set([n]) : new Set(reach));
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of reach) {
      if (n === graph.entry) continue;
      let meet: Set<number> | undefined;
      for (const p of preds.get(n) ?? []) {
        const dp = out.get(p);
        if (dp === undefined) continue;
        meet = meet === undefined ? new Set(dp) : new Set([...meet].filter((x) => dp.has(x)));
      }
      const next = new Set(meet ?? []);
      next.add(n);
      const cur = out.get(n);
      if (cur === undefined || cur.size !== next.size || [...next].some((x) => !cur.has(x))) {
        out.set(n, next);
        changed = true;
      }
    }
  }
  return out;
}

/** The fewest steps any run takes from entry to an end (each node run is one step), or null. */
export function fewestStepsToEnd(graph: DefinitionGraph): number | null {
  if (graph.entry === undefined) return null;
  const dist = new Map<number, number>([[graph.entry, 1]]);
  const queue = [graph.entry];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    if (n === undefined) continue;
    const d = dist.get(n) ?? 0;
    if (graph.ends[n] === true) return d;
    for (const s of graph.next[n] ?? []) {
      if (!dist.has(s)) {
        dist.set(s, d + 1);
        queue.push(s);
      }
    }
  }
  return null;
}

export type ApprovalWarningCode = 'approval_path_missing' | 'approval_already_used';
type Cover = 'none' | 'fresh' | 'spent';

/**
 * The shortest run, as node ids from entry, that reaches node `target` in the state publish's
 * approval-path warning describes: with no approval before it (`approval_path_missing`), or after
 * another sensitive step used the approval (`approval_already_used`). Null when none does. Walks
 * the same (node, cover) states as publish's check, so the two agree.
 */
export function approvalWitness(
  def: WorkflowDefinition,
  catalog: Catalog,
  code: ApprovalWarningCode,
  target: number,
): readonly string[] | null {
  const graph = buildGraph(def);
  if (graph.entry === undefined) return null;
  const want: Cover = code === 'approval_path_missing' ? 'none' : 'spent';
  const key = (i: number, c: Cover): string => `${String(i)}:${c}`;
  const parent = new Map<string, string | null>([[key(graph.entry, 'none'), null]]);
  const queue: { index: number; cover: Cover }[] = [{ index: graph.entry, cover: 'none' }];
  const sensitive = (node: NodeDef): boolean =>
    isNodeType(node.type) && catalog.node(node.type).requiresApproval;
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    const node = item === undefined ? undefined : def.nodes[item.index];
    if (item === undefined || node === undefined) continue;
    if (item.index === target && item.cover === want && sensitive(node)) {
      const path: string[] = [];
      let at: string | null | undefined = key(item.index, item.cover);
      while (at !== null && at !== undefined) {
        const index = Number(at.slice(0, at.indexOf(':')));
        path.unshift(def.nodes[index]?.id ?? '');
        at = parent.get(at);
      }
      return path;
    }
    let cover = item.cover;
    if (node.type === 'approval') cover = 'fresh';
    else if (sensitive(node) && cover === 'fresh') cover = 'spent';
    for (const s of graph.next[item.index] ?? []) {
      const k = key(s, cover);
      if (!parent.has(k)) {
        parent.set(k, key(item.index, item.cover));
        queue.push({ index: s, cover });
      }
    }
  }
  return null;
}
