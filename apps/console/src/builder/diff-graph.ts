import { MarkerType } from '@xyflow/react';
import type { WorkflowDefinition } from '@relay/contract';
import {
  BACK_IN,
  BACK_OUT,
  buildGraph,
  linksOf,
  TRIGGER_ID,
  type Graph,
  type GraphEdge,
} from './graph-model.js';

type NodeDef = WorkflowDefinition['nodes'][number];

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

interface Way {
  readonly source: string;
  readonly target: string;
  readonly label?: 'Yes' | 'No';
}

/** Every way a definition draws, keyed by step ids: the trigger's to the entry, then each step's. */
function waysOf(definition: WorkflowDefinition): Map<string, Way> {
  const out = new Map<string, Way>();
  if (definition.entry !== '') {
    out.set(edgeKey(TRIGGER_ID, undefined, definition.entry), {
      source: TRIGGER_ID,
      target: definition.entry,
    });
  }
  const seen = new Set<string>();
  for (const node of definition.nodes) {
    // A repeated id (a draft) keeps its first copy, as the graph's edges do.
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    for (const l of linksOf(node)) {
      out.set(edgeKey(node.id, l.label, l.target), { source: node.id, ...l });
    }
  }
  return out;
}

const GHOST = '\u0000ghost:';
/** A ghost's card id: its own id could be what a dangling link on the newer side names. */
const ghostId = (id: string): string => `${GHOST}${id}`;

/**
 * Two definitions as one graph (REQ-325): the `to` side's steps, with steps only `from` had drawn
 * as ghosts, each card and edge marked added, removed or changed. Changed means a step's type or
 * params differ; a step that only goes somewhere new is unchanged and its edges say so. The trigger
 * card is changed when the trigger is. Counts cover steps and the ways between them, not End or
 * Run stops pills.
 */
export function diffGraph(
  from: WorkflowDefinition,
  to: WorkflowDefinition,
): { graph: Graph; counts: DiffCounts } {
  const before = new Map<string, NodeDef>();
  for (const n of from.nodes) if (!before.has(n.id)) before.set(n.id, n);
  const after = new Map<string, NodeDef>();
  for (const n of to.nodes) if (!after.has(n.id)) after.set(n.id, n);
  const gone = new Set([...before.keys()].filter((id) => !after.has(id)));
  // A ghost's links reach other ghosts by their card ids and live steps by theirs; a link on the
  // newer side to a step it no longer has stays dangling, so it draws as missing, as anywhere.
  const cardOf = (id: string): string => (gone.has(id) ? ghostId(id) : id);
  const retarget = (target: string | null | undefined): string | null | undefined =>
    target == null ? target : cardOf(target);
  const ghosts: NodeDef[] = [...before.values()]
    .filter((n) => gone.has(n.id))
    .map((n) => ({
      ...n,
      id: ghostId(n.id),
      ...(n.next === undefined ? {} : { next: retarget(n.next) }),
      ...(n.on_true === undefined ? {} : { on_true: retarget(n.on_true) }),
      ...(n.on_false === undefined ? {} : { on_false: retarget(n.on_false) }),
    }));
  const base = buildGraph({ ...to, nodes: [...to.nodes, ...ghosts] });

  const marks = new Map<string, DiffMark>();
  for (const [id, node] of after) {
    const old = before.get(id);
    if (old === undefined) marks.set(id, 'added');
    else if (settingsOf(old) !== settingsOf(node)) marks.set(id, 'changed');
  }
  for (const id of gone) marks.set(ghostId(id), 'removed');
  if (canonical(from.trigger) !== canonical(to.trigger)) marks.set(TRIGGER_ID, 'changed');

  const oldWays = waysOf(from);
  const newWays = waysOf(to);
  const cards = new Map(base.nodes.map((n) => [n.id, n]));
  /** The step a card stands for, or null for the trigger's and pills' own cards. */
  const stepOf = (cardId: string): string | null => {
    if (cardId.startsWith(GHOST)) return cardId.slice(GHOST.length);
    const card = cards.get(cardId);
    return card?.data.kind === 'step' || card?.data.kind === 'missing' ? card.data.label : null;
  };
  const nameOf = (cardId: string): string =>
    cardId === TRIGGER_ID
      ? (cards.get(TRIGGER_ID)?.data.label ?? 'Trigger')
      : (stepOf(cardId) ?? cardId);

  let edgesAdded = 0;
  let edgesRemoved = 0;
  const drawn = new Set<string>();
  const ghostPills = new Set<string>();
  const edges: GraphEdge[] = base.edges.map((edge) => {
    const source = edge.source === TRIGGER_ID ? TRIGGER_ID : stepOf(edge.source);
    const target = stepOf(edge.target);
    const fromGhost = marks.get(edge.source) === 'removed';
    if (source === null || target === null) {
      // An End or Run stops pill: only a ghost's is marked, and pills are never counted.
      if (!fromGhost) return edge;
      ghostPills.add(edge.target);
      return withMark(edge, 'removed');
    }
    const key = edgeKey(source, edge.data?.branch, target);
    drawn.add(key);
    const mark = fromGhost ? 'removed' : !oldWays.has(key) && newWays.has(key) ? 'added' : null;
    if (mark === null) return edge;
    if (mark === 'added') edgesAdded += 1;
    else edgesRemoved += 1;
    return withMark(edge, mark);
  });

  // Ways only the older side had, between cards still drawn: dashed, in a loop's lane when they
  // closed a loop, and so left out of layout like any loop.
  const forward = new Map<string, string[]>();
  for (const e of edges) {
    if (e.data?.back === true) continue;
    forward.set(e.source, [...(forward.get(e.source) ?? []), e.target]);
  }
  const reaches = (start: string, goal: string): boolean => {
    const seen = new Set<string>();
    const todo = [start];
    while (todo.length > 0) {
      const at = todo.pop();
      if (at === undefined || seen.has(at)) continue;
      if (at === goal) return true;
      seen.add(at);
      todo.push(...(forward.get(at) ?? []));
    }
    return false;
  };
  for (const [key, way] of oldWays) {
    if (newWays.has(key) || drawn.has(key)) continue;
    const source = way.source === TRIGGER_ID ? TRIGGER_ID : cardOf(way.source);
    const target = cardOf(way.target);
    // An old way to a step neither side has can't be drawn; the list of changes still has it.
    if (!cards.has(source) || !cards.has(target)) continue;
    const back = reaches(target, source);
    edgesRemoved += 1;
    edges.push(
      withMark(
        {
          id: `\u0000was:${key}`,
          source,
          target,
          type: back ? 'back' : 'smoothstep',
          markerEnd: { type: MarkerType.ArrowClosed },
          ...(back ? { sourceHandle: BACK_OUT, targetHandle: BACK_IN } : {}),
          ...(way.label === undefined ? {} : { label: way.label }),
          ariaLabel: `${nameOf(source)} to ${nameOf(target)}${way.label === undefined ? '' : `, ${way.label}`}${back ? ', loops back' : ''}`,
          className: back ? 'graph-edge graph-edge-back' : 'graph-edge',
          data: { back, taken: false, ...(way.label === undefined ? {} : { branch: way.label }) },
        },
        'removed',
      ),
    );
  }

  // A ghost card shows its own id, not the card id that keeps it apart.
  const nodes = base.nodes.map((n) => {
    const mark = ghostPills.has(n.id) ? 'removed' : marks.get(n.id);
    const ghost = n.id.startsWith(GHOST);
    const goesTo = n.data.goesTo.replaceAll(GHOST, '');
    const after = n.data.after?.replaceAll(GHOST, '');
    if (mark === undefined && !ghost && goesTo === n.data.goesTo && after === n.data.after)
      return n;
    return {
      ...n,
      data: {
        ...n.data,
        goesTo,
        ...(after === undefined ? {} : { after }),
        ...(ghost ? { label: n.id.slice(GHOST.length) } : {}),
        ...(mark === undefined ? {} : { diff: mark }),
      },
    };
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
    // buildGraph named ways by card ids; a ghost's reads as its own id.
    graph: {
      ...base,
      nodes,
      edges: edges.map((e) =>
        e.ariaLabel?.includes(GHOST) === true
          ? { ...e, ariaLabel: e.ariaLabel.replaceAll(GHOST, '') }
          : e,
      ),
    },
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
