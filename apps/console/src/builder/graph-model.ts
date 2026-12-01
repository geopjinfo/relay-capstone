import { MarkerType, type Edge, type Node } from '@xyflow/react';
import type { Step, WorkflowDefinition } from '@relay/contract';

/** Handles on a card's right side that loops leave and return by, clear of the forward edges. */
export const BACK_OUT = 'back-out';
export const BACK_IN = 'back-in';

/** The trigger card's id. Node ids are author-chosen, so this one can't be a plain word. */
export const TRIGGER_ID = '\u0000trigger';

/** A node's latest step on a run: what its card shows and links to. */
export interface Visit {
  readonly seq: number;
  readonly status: string;
  readonly count: number;
}

export interface StepCardData extends Record<string, unknown> {
  readonly kind: 'trigger' | 'step' | 'missing' | 'end';
  /** The node id, the trigger's name, the id a missing card stands for, or "End". */
  readonly label: string;
  readonly type: string | null;
  /** Where the card goes, in words, for its accessible name. */
  readonly goesTo: string;
  /** Without a run, undefined; on a run, null until the node is reached. */
  readonly visit?: Visit | null;
  /** The step open in the run's inspector belongs to this card. */
  readonly current: boolean;
  /** An End pill's node: the path that ends here. */
  readonly after?: string;
}

export interface GraphEdgeData extends Record<string, unknown> {
  /** Goes back to a step already on the path from the trigger: drawn dashed, left out of layout. */
  readonly back: boolean;
  readonly taken: boolean;
  /** Which branch of a condition this edge is, so layout can put Yes on the left. */
  readonly branch?: 'Yes' | 'No';
  /** A back edge's return lane, right of every card; set by layout. */
  readonly laneX?: number;
}

export type StepNode = Node<StepCardData, 'step'>;
export type GraphEdge = Edge<GraphEdgeData>;

export interface Graph {
  readonly nodes: StepNode[];
  readonly edges: GraphEdge[];
}

export interface RunOverlay {
  readonly steps: readonly Pick<Step, 'step_seq' | 'node_id' | 'status'>[];
  readonly selectedStep: number | null;
}

const TRIGGER_NAMES: Readonly<Record<string, string>> = {
  webhook: 'Webhook trigger',
  manual: 'Manual trigger',
  schedule: 'Schedule trigger',
};

interface Link {
  readonly target: string;
  readonly label?: 'Yes' | 'No';
}

function linksOf(node: WorkflowDefinition['nodes'][number]): Link[] {
  const links: Link[] = [];
  if (node.next != null) links.push({ target: node.next });
  if (node.on_true != null) links.push({ target: node.on_true, label: 'Yes' });
  if (node.on_false != null) links.push({ target: node.on_false, label: 'No' });
  return links;
}

/**
 * Where a path ends after this node: a condition's empty branch, or any other node's empty
 * `next`. Each gets an End pill, so the end of a path is drawn, not implied.
 */
function endSlots(
  node: WorkflowDefinition['nodes'][number],
): { edge: string; label?: 'Yes' | 'No' }[] {
  if (node.type === 'condition') {
    return [
      ...(node.on_true == null ? [{ edge: 'yes', label: 'Yes' as const }] : []),
      ...(node.on_false == null ? [{ edge: 'no', label: 'No' as const }] : []),
    ];
  }
  return node.next == null ? [{ edge: 'next' }] : [];
}

function goesTo(links: readonly Link[]): string {
  if (links.length === 0) return 'end';
  return links
    .map((l) => (l.label === undefined ? l.target : `${l.label}: ${l.target}`))
    .join(', ');
}

/**
 * Edges that close a loop: DFS from the entry (then from anything it can't reach), and an edge
 * into a node still on the stack goes back. Iterative, so a long chain can't overflow the stack.
 */
function backEdges(entry: string, out: ReadonlyMap<string, readonly string[]>): Set<string> {
  const back = new Set<string>();
  const state = new Map<string, 'open' | 'done'>();
  const visit = (root: string): void => {
    if (state.has(root)) return;
    const stack: { id: string; next: number }[] = [{ id: root, next: 0 }];
    state.set(root, 'open');
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top === undefined) break;
      const targets = out.get(top.id) ?? [];
      const target = targets[top.next];
      if (target === undefined) {
        state.set(top.id, 'done');
        stack.pop();
        continue;
      }
      top.next += 1;
      const seen = state.get(target);
      if (seen === 'open') back.add(`${top.id}\u0000${target}`);
      else if (seen === undefined) {
        state.set(target, 'open');
        stack.push({ id: target, next: 0 });
      }
    }
  };
  visit(entry);
  for (const id of out.keys()) visit(id);
  return back;
}

function visitsOf(run: RunOverlay): Map<string, Visit> {
  const visits = new Map<string, Visit>();
  for (const step of [...run.steps].sort((a, b) => a.step_seq - b.step_seq)) {
    const count = (visits.get(step.node_id)?.count ?? 0) + 1;
    visits.set(step.node_id, { seq: step.step_seq, status: step.status, count });
  }
  return visits;
}

function takenOf(run: RunOverlay): Set<string> {
  const order = [...run.steps].sort((a, b) => a.step_seq - b.step_seq).map((s) => s.node_id);
  const taken = new Set<string>();
  order.forEach((id, i) => taken.add(`${i === 0 ? TRIGGER_ID : (order[i - 1] ?? '')}\u0000${id}`));
  return taken;
}

/**
 * A definition as cards and edges, positions left at zero for `layoutGraph`. With a run, each
 * card carries its latest step and the edges the run took are marked (REQ-249).
 */
export function buildGraph(definition: WorkflowDefinition, run?: RunOverlay): Graph {
  const ids = new Set(definition.nodes.map((n) => n.id));
  const missingId = (id: string): string => {
    let candidate = `\u0000missing:${id}`;
    while (ids.has(candidate)) candidate += '_';
    return candidate;
  };
  const visits = run === undefined ? undefined : visitsOf(run);
  const taken = run === undefined ? new Set<string>() : takenOf(run);
  const current = (seq: number | undefined): boolean =>
    seq !== undefined && run?.selectedStep === seq;

  const out = new Map<string, string[]>();
  const links = new Map<string, Link[]>();
  out.set(TRIGGER_ID, [definition.entry]);
  for (const node of definition.nodes) {
    const l = linksOf(node);
    links.set(node.id, l);
    out.set(
      node.id,
      l.map((x) => x.target),
    );
  }
  const back = backEdges(TRIGGER_ID, out);

  const nodes: StepNode[] = [
    {
      id: TRIGGER_ID,
      type: 'step',
      position: { x: 0, y: 0 },
      data: {
        kind: 'trigger',
        label: TRIGGER_NAMES[definition.trigger.type] ?? `${definition.trigger.type} trigger`,
        type: null,
        goesTo: definition.entry,
        current: false,
      },
    },
  ];
  for (const node of definition.nodes) {
    const visit = visits === undefined ? undefined : (visits.get(node.id) ?? null);
    nodes.push({
      id: node.id,
      type: 'step',
      position: { x: 0, y: 0 },
      data: {
        kind: 'step',
        label: node.id,
        type: node.type,
        goesTo: goesTo(links.get(node.id) ?? []),
        ...(visit === undefined ? {} : { visit }),
        current: current(visit?.seq),
      },
    });
  }

  const edges: GraphEdge[] = [];
  const missing = new Map<string, string>();
  const addEdge = (source: string, link: Link): void => {
    let target = link.target;
    if (!ids.has(target)) {
      const existing = missing.get(target);
      if (existing === undefined) {
        const id = missingId(target);
        missing.set(target, id);
        nodes.push({
          id,
          type: 'step',
          position: { x: 0, y: 0 },
          data: { kind: 'missing', label: target, type: null, goesTo: 'end', current: false },
        });
        target = id;
      } else target = existing;
    }
    const key = `${source}\u0000${link.target}`;
    const isBack = back.has(key);
    const isTaken = taken.has(key);
    // Every pass round a loop is more steps; say where it stops (the step cap, REQ-016).
    const label = isBack
      ? `Loop: the run stops at ${String(definition.limits.max_steps)} steps`
      : link.label;
    edges.push({
      id: `${source}\u0000${link.label ?? 'next'}`,
      source,
      target,
      type: isBack ? 'back' : 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed },
      ...(isBack ? { sourceHandle: BACK_OUT, targetHandle: BACK_IN } : {}),
      ...(label === undefined ? {} : { label }),
      className: ['graph-edge', isBack ? 'graph-edge-back' : '', isTaken ? 'graph-edge-taken' : '']
        .filter((c) => c !== '')
        .join(' '),
      data: {
        back: isBack,
        taken: isTaken,
        ...(link.label === undefined ? {} : { branch: link.label }),
      },
    });
  };
  addEdge(TRIGGER_ID, { target: definition.entry });
  for (const node of definition.nodes)
    for (const l of links.get(node.id) ?? []) addEdge(node.id, l);
  for (const node of definition.nodes) {
    for (const slot of endSlots(node)) {
      const id = `\u0000end:${node.id}:${slot.edge}`;
      nodes.push({
        id,
        type: 'step',
        position: { x: 0, y: 0 },
        data: {
          kind: 'end',
          label: 'End',
          type: null,
          goesTo: 'end',
          current: false,
          after: slot.label === undefined ? node.id : `${node.id}, ${slot.label}`,
        },
      });
      edges.push({
        id: `${node.id}\u0000${slot.label ?? 'next'}`,
        source: node.id,
        target: id,
        type: 'smoothstep',
        markerEnd: { type: MarkerType.ArrowClosed },
        ...(slot.label === undefined ? {} : { label: slot.label }),
        className: 'graph-edge graph-edge-end',
        data: {
          back: false,
          taken: false,
          ...(slot.label === undefined ? {} : { branch: slot.label }),
        },
      });
    }
  }
  return { nodes, edges };
}
