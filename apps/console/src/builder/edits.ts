import type { WorkflowDefinition } from '@relay/contract';

export type NodeDef = WorkflowDefinition['nodes'][number];

/** A node's ways out. A condition has `on_true` and `on_false`; every other type has `next`. */
export type Port = 'next' | 'on_true' | 'on_false';

/**
 * An edge by where it leaves: the trigger, or a node's port. An End pill's edge counts. Node ids
 * are author-chosen, so the trigger isn't a name one could take.
 */
export type EdgeRef = { readonly trigger: true } | { readonly from: string; readonly port: Port };

/** What deleting a condition keeps: one branch, or nothing (its way in ends there). */
export type BranchChoice = 'keep_yes' | 'keep_no' | 'end';

export type EditFailure =
  | 'unknown_node'
  | 'unknown_port'
  | 'branch_choice_needed'
  | 'invalid_type'
  | 'nothing_selected'
  | 'bad_clipboard';

export type EditResult =
  | { readonly ok: true; readonly definition: WorkflowDefinition }
  | { readonly ok: false; readonly reason: EditFailure; readonly message: string };

export const fail = (reason: EditFailure, message: string): EditResult => ({
  ok: false,
  reason,
  message,
});
export const done = (definition: WorkflowDefinition): EditResult => ({ ok: true, definition });

export const isCondition = (node: Pick<NodeDef, 'type'>): boolean => node.type === 'condition';

export function portsOf(node: Pick<NodeDef, 'type'>): readonly Port[] {
  return isCondition(node) ? ['on_true', 'on_false'] : ['next'];
}

const PORTS: readonly Port[] = ['next', 'on_true', 'on_false'];

/** The node's links, with ports its type doesn't have left out. */
export function linksOf(node: NodeDef): { port: Port; target: string }[] {
  return portsOf(node).flatMap((port) => {
    const target = node[port];
    return target == null ? [] : [{ port, target }];
  });
}

/** An id lowercase, `a-z0-9_`, never empty, so it reads well in a template (`{{http_request_2.status}}`). */
function slug(base: string): string {
  const s = base
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return s === '' ? 'step' : s.slice(0, 80);
}

/** `base` when free, else `base_2`, `base_3`, …: the first id no node and no `taken` id has. */
export function freeId(
  definition: WorkflowDefinition,
  base: string,
  taken: ReadonlySet<string> = new Set(),
): string {
  const used = new Set(definition.nodes.map((n) => n.id));
  const root = slug(base);
  if (!used.has(root) && !taken.has(root)) return root;
  for (let i = 2; ; i += 1) {
    const id = `${root}_${String(i)}`;
    if (!used.has(id) && !taken.has(id)) return id;
  }
}

export function targetOf(definition: WorkflowDefinition, edge: EdgeRef): string | null | undefined {
  if (!('port' in edge)) return definition.entry === '' ? null : definition.entry;
  const node = definition.nodes.find((n) => n.id === edge.from);
  if (node === undefined || !portsOf(node).includes(edge.port)) return undefined;
  return node[edge.port] ?? null;
}

export function pointEdge(
  definition: WorkflowDefinition,
  edge: EdgeRef,
  target: string | null,
): WorkflowDefinition {
  if (!('port' in edge)) return { ...definition, entry: target ?? '' };
  const { from, port } = edge;
  return {
    ...definition,
    nodes: definition.nodes.map((n) => (n.id === from ? { ...n, [port]: target } : n)),
  };
}

export function checkEdge(definition: WorkflowDefinition, edge: EdgeRef): EditResult | null {
  if (targetOf(definition, edge) !== undefined || !('port' in edge)) return null;
  const node = definition.nodes.find((n) => n.id === edge.from);
  return node === undefined
    ? fail('unknown_node', `There's no step ${edge.from}.`)
    : fail('unknown_port', `A ${node.type} step has no ${edge.port} way out.`);
}

/**
 * A new step on an edge: the edge's source points at it and it points where the edge went.
 * A condition takes the old target on its Yes branch; its No branch starts at End.
 */
export function insertStep(
  definition: WorkflowDefinition,
  edge: EdgeRef,
  step: { readonly type: string; readonly params?: NodeDef['params'] },
): EditResult & { readonly id?: string } {
  if (step.type.trim() === '') return fail('invalid_type', 'Pick a step type.');
  const bad = checkEdge(definition, edge);
  if (bad !== null) return bad;
  const target = targetOf(definition, edge) ?? null;
  const id = freeId(definition, step.type);
  const node: NodeDef = {
    id,
    type: step.type,
    ...(step.params === undefined ? {} : { params: step.params }),
    ...(isCondition(step) ? { on_true: target, on_false: null } : { next: target }),
  };
  const added = { ...definition, nodes: [...definition.nodes, node] };
  return { ...done(pointEdge(added, edge, id)), id };
}

/** Points a way out at a step (itself too: a loop) or, with null, at End. */
export function connect(
  definition: WorkflowDefinition,
  edge: EdgeRef,
  target: string | null,
): EditResult {
  const bad = checkEdge(definition, edge);
  if (bad !== null) return bad;
  if (target !== null && !definition.nodes.some((n) => n.id === target)) {
    return fail('unknown_node', `There's no step ${target}.`);
  }
  return done(pointEdge(definition, edge, target));
}

export function setEntry(definition: WorkflowDefinition, id: string): EditResult {
  return connect(definition, { trigger: true }, id);
}

export function reachable(definition: WorkflowDefinition): Set<string> {
  const byId = new Map(definition.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const stack = definition.entry === '' ? [] : [definition.entry];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    const node = byId.get(id);
    if (node === undefined || seen.has(id)) continue;
    seen.add(id);
    for (const l of linksOf(node)) stack.push(l.target);
  }
  return seen;
}

function reachableFrom(definition: WorkflowDefinition, start: string | null): Set<string> {
  return start === null ? new Set() : reachable({ ...definition, entry: start });
}

/**
 * Deletes steps. Edges into a deleted step move to where it went, passing straight through a
 * chain of deleted steps; a condition goes where its `choices` entry says. Steps only a dropped
 * branch reached are deleted with it; a step nothing reached before stays, as the author left it.
 */
export function deleteSteps(
  definition: WorkflowDefinition,
  ids: readonly string[],
  choices: Readonly<Record<string, BranchChoice>> = {},
): EditResult {
  if (ids.length === 0) return fail('nothing_selected', 'Select a step to delete.');
  const byId = new Map(definition.nodes.map((n) => [n.id, n]));
  const doomed = new Set(ids);
  for (const id of doomed) {
    if (!byId.has(id)) return fail('unknown_node', `There's no step ${id}.`);
  }
  const unchosen = [...doomed].filter(
    (id) => isCondition(byId.get(id) ?? { type: '' }) && choices[id] === undefined,
  );
  if (unchosen.length > 0) {
    return fail(
      'branch_choice_needed',
      `Say which branch to keep for ${unchosen.join(', ')}: Yes, No or neither.`,
    );
  }
  const before = reachable(definition);
  const dropped: string[] = [];
  const onward = (id: string): string | null => {
    const node = byId.get(id);
    if (node === undefined) return null;
    if (!isCondition(node)) return node.next ?? null;
    const choice = choices[id];
    const kept = choice === 'keep_yes' ? node.on_true : choice === 'keep_no' ? node.on_false : null;
    for (const port of ['on_true', 'on_false'] as const) {
      const t = node[port];
      if (t != null && t !== kept) dropped.push(t);
    }
    return kept ?? null;
  };
  const exits = new Map<string, string | null>();
  for (const id of doomed) exits.set(id, onward(id));
  // A deleted step passes on to where it went; a loop of deleted steps goes to End.
  const resolve = (target: string | null): string | null => {
    const passed = new Set<string>();
    let t = target;
    while (t !== null && doomed.has(t)) {
      if (passed.has(t)) return null;
      passed.add(t);
      t = exits.get(t) ?? null;
    }
    return t;
  };
  const rewired: WorkflowDefinition = {
    ...definition,
    entry: resolve(definition.entry === '' ? null : definition.entry) ?? '',
    nodes: definition.nodes
      .filter((n) => !doomed.has(n.id))
      .map((n) => {
        const out: NodeDef = { ...n };
        for (const port of PORTS) {
          const t = n[port];
          if (t != null) out[port] = resolve(t);
        }
        return out;
      }),
  };
  // What the dropped branches reached and the rest of the workflow no longer does.
  const after = reachable(rewired);
  const orphans = new Set<string>();
  for (const start of dropped) {
    for (const id of reachableFrom(definition, start)) {
      if (before.has(id) && !after.has(id) && !doomed.has(id)) orphans.add(id);
    }
  }
  if (orphans.size === 0) return done(rewired);
  // The orphans only lead among themselves or to steps still drawn, so they go without rewiring.
  return done({
    ...rewired,
    nodes: rewired.nodes
      .filter((n) => !orphans.has(n.id))
      .map((n) => {
        const out: NodeDef = { ...n };
        for (const port of PORTS) {
          const t = n[port];
          if (t != null && orphans.has(t)) out[port] = null;
        }
        return out;
      }),
  });
}
