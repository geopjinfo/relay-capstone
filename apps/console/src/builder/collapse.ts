import {
  BACK_IN,
  BACK_OUT,
  TRIGGER_ID,
  type Graph,
  type GraphEdge,
  type StepNode,
} from './graph-model.js';

export type Branch = 'Yes' | 'No';

/** A condition's branch, as the collapsed set holds it. Node ids are author text, hence the NUL. */
export const branchKey = (condition: string, branch: Branch): string =>
  `${condition}\u0000${branch}`;

const adjacency = new WeakMap<readonly GraphEdge[], ReadonlyMap<string, readonly GraphEdge[]>>();

/** Each card's links out, built once per edge list: a fold asks for it twice per branch. */
export function adjacencyOf(
  edges: readonly GraphEdge[],
): ReadonlyMap<string, readonly GraphEdge[]> {
  const known = adjacency.get(edges);
  if (known !== undefined) return known;
  const out = new Map<string, GraphEdge[]>();
  for (const e of edges) {
    const from = out.get(e.source);
    if (from === undefined) out.set(e.source, [e]);
    else from.push(e);
  }
  adjacency.set(edges, out);
  return out;
}

function reach(from: string, edges: readonly GraphEdge[], skip: GraphEdge): Set<string> {
  const out = adjacencyOf(edges);
  const seen = new Set<string>();
  const stack = [from];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of out.get(id) ?? []) if (e !== skip) stack.push(e.target);
  }
  return seen;
}

/** A card's name in a link's accessible name, as graph-model says it. */
function nameOf(graph: Graph, id: string): string {
  const data = graph.nodes.find((n) => n.id === id)?.data;
  if (data === undefined) return id;
  return data.kind === 'missing' ? `missing ${data.label}` : data.label;
}

/**
 * The cards a branch owns: reached through its edge and not otherwise from the trigger. So a
 * card the other branch also reaches, or a loop's target above the condition, stays drawn.
 */
function owned(graph: Graph, edge: GraphEdge): Set<string> {
  const elsewhere = reach(TRIGGER_ID, graph.edges, edge);
  if (!elsewhere.has(edge.source)) return new Set();
  return new Set([...reach(edge.target, graph.edges, edge)].filter((id) => !elsewhere.has(id)));
}

/** Count actual steps and the steps already represented by chips. */
function stepsIn(graph: Graph, ids: ReadonlySet<string>): number {
  let steps = 0;
  for (const node of graph.nodes) {
    if (!ids.has(node.id)) continue;
    if (node.data.kind === 'collapsed') steps += node.data.hidden ?? 0;
    else if (node.data.kind === 'step') steps += 1;
  }
  return steps;
}

const branchEdge = (graph: Graph, condition: string, branch: Branch): GraphEdge | undefined =>
  graph.edges.find((e) => e.source === condition && e.data?.branch === branch && !e.data.back);

function fold(graph: Graph, condition: string, branch: Branch): Graph {
  const edge = branchEdge(graph, condition, branch);
  if (edge === undefined) return graph;
  const hidden = owned(graph, edge);
  const steps = stepsIn(graph, hidden);
  if (steps === 0) return graph;
  const chip = `\u0000collapsed:${condition}:${branch}`;
  const summary: StepNode = {
    id: chip,
    type: 'step',
    position: { x: 0, y: 0 },
    data: {
      kind: 'collapsed',
      label: steps === 1 ? '1 step' : `${String(steps)} steps`,
      type: null,
      goesTo: 'hidden steps',
      current: false,
      after: graph.nodes.find((n) => n.id === condition)?.data.label ?? condition,
      of: condition,
      branch,
      hidden: steps,
    },
  };
  // Links out of the branch leave from its chip, once per target, a forward link over a loop.
  const out = new Map<string, GraphEdge>();
  for (const e of graph.edges) {
    if (!hidden.has(e.source) || hidden.has(e.target)) continue;
    const seen = out.get(e.target);
    if (seen !== undefined && seen.data?.back !== true) continue;
    const back = e.data?.back === true;
    const { label, ...exit } = e;
    out.set(e.target, {
      ...exit,
      id: `${chip}\u0000${e.target}`,
      source: chip,
      ...(back ? { sourceHandle: BACK_OUT, targetHandle: BACK_IN } : {}),
      ...(back && label !== undefined ? { label } : {}),
      ariaLabel: `${branch} branch of ${summary.data.after ?? ''}, hidden, to ${nameOf(graph, e.target)}${back ? ', loops back' : ''}`,
      data: { back, taken: false },
    });
  }
  return {
    nodes: [...graph.nodes.filter((n) => !hidden.has(n.id)), summary],
    edges: [
      ...graph.edges.filter((e) => !hidden.has(e.source) && !hidden.has(e.target)),
      ...graph.edges
        .filter((e) => !hidden.has(e.source) && hidden.has(e.target))
        .map((e) => ({
          ...e,
          target: chip,
          ariaLabel:
            e === edge
              ? `${summary.data.after ?? ''} to its collapsed ${branch} branch`
              : `${e.ariaLabel ?? `${e.source} to ${e.target}`}, enters the collapsed ${branch} branch of ${summary.data.after ?? ''}`,
        })),
      ...out.values(),
    ],
  };
}

/**
 * The builder's graph with each collapsed branch folded into one chip (REQ-315), and each
 * condition card told which of its open branches can fold and how many steps each holds.
 * A branch whose condition sits inside another folded branch stays as it is.
 */
export function collapse(graph: Graph, collapsed: ReadonlySet<string>): Graph {
  let shown = graph;
  for (const node of graph.nodes) {
    if (node.data.type !== 'condition') continue;
    for (const branch of ['Yes', 'No'] as const) {
      if (!collapsed.has(branchKey(node.id, branch))) continue;
      if (shown.nodes.some((n) => n.id === node.id)) shown = fold(shown, node.id, branch);
    }
  }
  return {
    edges: shown.edges,
    nodes: shown.nodes.map((node) => {
      if (node.data.type !== 'condition') return node;
      const sizes: { Yes?: number; No?: number } = {};
      for (const branch of ['Yes', 'No'] as const) {
        const edge = branchEdge(shown, node.id, branch);
        if (edge === undefined || edge.target.startsWith('\u0000collapsed:')) continue;
        const steps = stepsIn(shown, owned(shown, edge));
        if (steps > 0) sizes[branch] = steps;
      }
      return { ...node, data: { ...node.data, foldable: sizes } };
    }),
  };
}

/**
 * The collapsed keys whose branch still holds a step, judged as `fold` judges it. An edit can
 * delete a condition, empty its branch or point it at a step another path reaches; without this,
 * the branch filled again later would come back already collapsed.
 */
export function pruneCollapsed(collapsed: ReadonlySet<string>, graph: Graph): ReadonlySet<string> {
  if (collapsed.size === 0) return collapsed;
  const kept = new Set(
    [...collapsed].filter((key) =>
      graph.nodes.some((n) =>
        (['Yes', 'No'] as const).some((branch) => {
          if (n.data.type !== 'condition' || branchKey(n.id, branch) !== key) return false;
          const edge = branchEdge(graph, n.id, branch);
          return edge !== undefined && stepsIn(graph, owned(graph, edge)) > 0;
        }),
      ),
    ),
  );
  return kept.size === collapsed.size ? collapsed : kept;
}

/** A folded group's chip key, as the chip's Expand button reports it (REQ-326 part five). */
export const groupFoldKey = (group: string): string => `\u0000groupfold:${group}`;

/** The group a fold key names, or null for a branch's key. */
export const groupOfFoldKey = (key: string): string | null =>
  key.startsWith('\u0000groupfold:') ? key.slice('\u0000groupfold:'.length) : null;

export interface FoldableGroup {
  readonly id: string;
  readonly name: string;
  readonly collapsed?: boolean | undefined;
}

/**
 * Each folded group's drawn steps as one chip, with links into and out of the group moved to the
 * chip as `fold` moves a branch's. A group whose steps a folded branch already hides has no chip.
 */
export function foldGroups(
  graph: Graph,
  groups: readonly FoldableGroup[],
  groupOf: Readonly<Record<string, string>>,
): Graph {
  let shown = graph;
  for (const group of groups) {
    if (group.collapsed !== true) continue;
    const hidden = new Set(
      shown.nodes
        .filter((n) => n.data.kind === 'step' && groupOf[n.id] === group.id)
        .map((n) => n.id),
    );
    if (hidden.size === 0) continue;
    const chip = groupFoldKey(group.id);
    const steps = hidden.size;
    const summary: StepNode = {
      id: chip,
      type: 'step',
      position: { x: 0, y: 0 },
      data: {
        kind: 'collapsed',
        label: steps === 1 ? '1 step' : `${String(steps)} steps`,
        type: null,
        goesTo: 'hidden steps',
        current: false,
        after: group.name,
        of: group.id,
        group: group.name,
        hidden: steps,
      },
    };
    const out = new Map<string, GraphEdge>();
    for (const e of shown.edges) {
      if (!hidden.has(e.source) || hidden.has(e.target)) continue;
      const seen = out.get(e.target);
      if (seen !== undefined && seen.data?.back !== true) continue;
      const back = e.data?.back === true;
      const branch = e.data?.branch;
      // A branch leaving the group keeps its Yes or No, so the layout still puts Yes left.
      out.set(e.target, {
        ...e,
        id: `${chip}\u0000${e.target}`,
        source: chip,
        ...(back ? { sourceHandle: BACK_OUT, targetHandle: BACK_IN } : {}),
        ariaLabel: `Group ${group.name}, folded, to ${nameOf(shown, e.target)}${back ? ', loops back' : ''}`,
        data: { back, taken: false, ...(branch === undefined ? {} : { branch }) },
      });
    }
    // One link in per source and branch, so a step entering two members draws once.
    const into = new Map<string, GraphEdge>();
    for (const e of shown.edges) {
      const way = `${e.source}\u0000${e.data?.branch ?? ''}`;
      if (hidden.has(e.source) || !hidden.has(e.target) || into.has(way)) continue;
      into.set(way, {
        ...e,
        id: `${way}\u0000${chip}`,
        target: chip,
        ariaLabel: `${e.ariaLabel ?? `${e.source} to ${e.target}`}, enters the folded group ${group.name}`,
      });
    }
    shown = {
      nodes: [...shown.nodes.filter((n) => !hidden.has(n.id)), summary],
      edges: [
        ...shown.edges.filter((e) => !hidden.has(e.source) && !hidden.has(e.target)),
        ...into.values(),
        ...out.values(),
      ],
    };
  }
  return shown;
}
