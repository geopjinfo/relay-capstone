import type { WorkflowDefinition } from '@relay/contract';
import { linksOf, type NodeDef } from './edits.js';
import { MarkerType } from '@xyflow/react';
import { buildGraph, TRIGGER_ID, type Graph, type GraphEdge } from './graph-model.js';

/** How a step or edge differs between the two definitions compared. */
export type DiffMark = 'added' | 'removed' | 'changed';

export interface DiffCounts {
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly edgesAdded: number;
  readonly edgesRemoved: number;
}

/** JSON with object keys sorted, so key order is never a change (the api's diff ignores it too). */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) sorted[k] = Reflect.get(v, k);
    return sorted;
  });
}

/** A step's own settings: its type and params. Where it goes is an edge, marked on the edge. */
function settingsOf(node: NodeDef): string {
  return canonical({ type: node.type, params: node.params ?? {} });
}

const edgeKey = (source: string, label: string | undefined, target: string): string =>
  `${source}\u0000${label ?? ''}\u0000${target}`;

function edgesOf(
  definition: WorkflowDefinition,
): Map<string, { source: string; label?: 'Yes' | 'No'; target: string }> {
  const out = new Map<string, { source: string; label?: 'Yes' | 'No'; target: string }>();
  if (definition.entry !== '') {
    out.set(edgeKey(TRIGGER_ID, undefined, definition.entry), {
      source: TRIGGER_ID,
      target: definition.entry,
    });
  }
  const seen = new Set<string>();
  for (const node of definition.nodes) {
    // A repeated id (a draft) keeps its first copy, as the graph does.
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    for (const l of linksOf(node)) {
      const label = l.port === 'on_true' ? 'Yes' : l.port === 'on_false' ? 'No' : undefined;
      out.set(edgeKey(node.id, label, l.target), {
        source: node.id,
        target: l.target,
        ...(label === undefined ? {} : { label }),
      });
    }
  }
  return out;
}

/** The edge's key from what the graph drew: its source card, branch and the step it reaches. */
function keyOfDrawn(edge: GraphEdge, targetOf: (cardId: string) => string): string {
  return edgeKey(edge.source, edge.data?.branch, targetOf(edge.target));
}

/**
 * Two definitions as one graph (REQ-325): the `to` side's steps, with steps only `from` had drawn
 * as ghosts, each card and edge marked added, removed or changed. Changed means a step's type or
 * params differ; a step that only goes somewhere new is unchanged and its edges say so. The trigger
 * card is changed when the trigger is.
 */
export function diffGraph(
  from: WorkflowDefinition,
  to: WorkflowDefinition,
): { graph: Graph; counts: DiffCounts } {
  const before = new Map<string, NodeDef>();
  for (const n of from.nodes) if (!before.has(n.id)) before.set(n.id, n);
  const after = new Map<string, NodeDef>();
  for (const n of to.nodes) if (!after.has(n.id)) after.set(n.id, n);
  const ghosts = [...before.values()].filter((n) => !after.has(n.id));
  const merged: WorkflowDefinition = { ...to, nodes: [...to.nodes, ...ghosts] };
  const base = buildGraph(merged);

  const marks = new Map<string, DiffMark>();
  for (const [id, node] of after) {
    const old = before.get(id);
    if (old === undefined) marks.set(id, 'added');
    else if (settingsOf(old) !== settingsOf(node)) marks.set(id, 'changed');
  }
  for (const g of ghosts) marks.set(g.id, 'removed');
  if (canonical(from.trigger) !== canonical(to.trigger)) marks.set(TRIGGER_ID, 'changed');

  const oldEdges = edgesOf(from);
  const newEdges = edgesOf(to);
  const label = (id: string): string => base.nodes.find((n) => n.id === id)?.data.label ?? id;
  const targetOf = (cardId: string): string => {
    const card = base.nodes.find((n) => n.id === cardId);
    return card?.data.kind === 'step' || card?.data.kind === 'missing' ? card.data.label : cardId;
  };

  let edgesAdded = 0;
  let edgesRemoved = 0;
  const drawn = new Set<string>();
  const edges: GraphEdge[] = base.edges.map((edge) => {
    const key = keyOfDrawn(edge, targetOf);
    drawn.add(key);
    // A ghost's own edges came from the old definition; every other edge is the new one's.
    const ghostEdge = marks.get(edge.source) === 'removed';
    const mark: DiffMark | null = ghostEdge
      ? 'removed'
      : !oldEdges.has(key) && newEdges.has(key)
        ? 'added'
        : null;
    if (mark === null) return edge;
    if (mark === 'added') edgesAdded += 1;
    else edgesRemoved += 1;
    return withMark(edge, mark);
  });
  // Edges only the old definition had, between steps the new one still has: drawn dashed.
  for (const [key, e] of oldEdges) {
    if (newEdges.has(key) || drawn.has(key)) continue;
    const target = base.nodes.some((n) => n.id === e.target) ? e.target : null;
    if (target === null) continue;
    edgesRemoved += 1;
    edges.push(
      withMark(
        {
          id: `\u0000was:${key}`,
          source: e.source,
          target,
          type: 'smoothstep',
          markerEnd: { type: MarkerType.ArrowClosed },
          ...(e.label === undefined ? {} : { label: e.label }),
          ariaLabel: `${label(e.source)} to ${label(target)}${e.label === undefined ? '' : `, ${e.label}`}`,
          className: 'graph-edge',
          data: {
            back: false,
            taken: false,
            ...(e.label === undefined ? {} : { branch: e.label }),
          },
        },
        'removed',
      ),
    );
  }

  const nodes = base.nodes.map((n) => {
    const mark = marks.get(n.id);
    return mark === undefined ? n : { ...n, data: { ...n.data, diff: mark } };
  });
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const [id, m] of marks) {
    if (id === TRIGGER_ID) continue;
    if (m === 'added') added += 1;
    else if (m === 'removed') removed += 1;
    else changed += 1;
  }
  return {
    graph: { ...base, nodes, edges },
    counts: { added, removed, changed, edgesAdded, edgesRemoved },
  };
}

function withMark(edge: GraphEdge, mark: 'added' | 'removed'): GraphEdge {
  return {
    ...edge,
    className: `${edge.className ?? 'graph-edge'} graph-edge-${mark}`,
    ariaLabel: `${edge.ariaLabel ?? ''}, ${mark}`,
    ...(edge.data === undefined ? {} : { data: { ...edge.data, diff: mark } }),
  };
}
