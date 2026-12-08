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
  | 'duplicate_id'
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

// Lowercase `a-z0-9_` and never empty, so the id reads well in a template (`{{delay_2.until}}`).
function slug(base: string, room: number): string {
  const s = base
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return s === '' ? 'step' : s.slice(0, room);
}

/**
 * `base` (with `suffix`) when free, else `base_2`, `base_3`, …: the first id no node and no
 * `taken` id has. The suffix survives the length cut, so `_copy` never falls off a long id.
 */
export function freeId(
  definition: WorkflowDefinition,
  base: string,
  taken: ReadonlySet<string> = new Set(),
  suffix = '',
): string {
  const used = new Set(definition.nodes.map((n) => n.id));
  const root = `${slug(base, 80 - suffix.length)}${suffix}`;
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

/** Ids more than one node has. A draft can hold them (publish refuses it, D-050). */
export function repeatedIds(definition: WorkflowDefinition): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const n of definition.nodes) (seen.has(n.id) ? repeated : seen).add(n.id);
  return repeated;
}

// An edit names a step by id, so it can't tell two steps with one id apart: refuse rather than guess.
function refuseRepeated(definition: WorkflowDefinition, ids: readonly string[]): EditResult | null {
  const repeated = repeatedIds(definition);
  const hit = ids.find((id) => repeated.has(id));
  return hit === undefined
    ? null
    : fail('duplicate_id', `Two steps are called ${hit}. Rename one before changing either.`);
}

export function checkEdge(definition: WorkflowDefinition, edge: EdgeRef): EditResult | null {
  if ('port' in edge) {
    const repeated = refuseRepeated(definition, [edge.from]);
    if (repeated !== null) return repeated;
  }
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
  const repeated = target === null ? null : refuseRepeated(definition, [target]);
  if (repeated !== null) return repeated;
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
  const repeated = refuseRepeated(definition, [...doomed]);
  if (repeated !== null) return repeated;
  // Own keys only: a step called `constructor` must not find Object.prototype's.
  const choiceOf = (id: string): BranchChoice | undefined =>
    Object.hasOwn(choices, id) ? choices[id] : undefined;
  const unchosen = [...doomed].filter(
    (id) => isCondition(byId.get(id) ?? { type: '' }) && choiceOf(id) === undefined,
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
    const choice = choiceOf(id);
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

/** Every param of one step replaced at once, as one edit (REQ-494: picking an operation). */
export function setParams(
  definition: WorkflowDefinition,
  id: string,
  params: Readonly<Record<string, unknown>>,
): EditResult {
  const repeated = refuseRepeated(definition, [id]);
  if (repeated !== null) return repeated;
  if (!definition.nodes.some((n) => n.id === id))
    return fail('unknown_node', `There's no step ${id}.`);
  return done({
    ...definition,
    nodes: definition.nodes.map((n) => (n.id === id ? { ...n, params: { ...params } } : n)),
  });
}

/**
 * One param of one step set to `value`, or removed when it's undefined (REQ-318). Values aren't
 * checked here: the form checks what it can and publish has the last word.
 */
export function setParam(
  definition: WorkflowDefinition,
  id: string,
  key: string,
  value: unknown,
): EditResult {
  const repeated = refuseRepeated(definition, [id]);
  if (repeated !== null) return repeated;
  if (!definition.nodes.some((n) => n.id === id))
    return fail('unknown_node', `There's no step ${id}.`);
  return done({
    ...definition,
    nodes: definition.nodes.map((n) => {
      if (n.id !== id) return n;
      const rest = Object.fromEntries(Object.entries(n.params ?? {}).filter(([k]) => k !== key));
      return { ...n, params: value === undefined ? rest : { ...rest, [key]: value } };
    }),
  });
}
