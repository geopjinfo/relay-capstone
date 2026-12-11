import dagre from '@dagrejs/dagre';
import type { Graph, GraphEdge, StepCardData, StepNode } from './graph-model.js';

/** Every card's size: fixed, so layout needs no measuring pass. */
export const CARD = { width: 224, height: 88 } as const;
/** Which way a graph reads: down the page, or left to right as the workflow page's overview draws it (D-2358). */
export type FlowDirection = 'TB' | 'LR';
/** An End pill's size. */
export const PILL = { width: 72, height: 28 } as const;

/** An approval's Run stops pill (REQ-512): wider than End for its two words. */
export const STOP = { width: 96, height: 28 } as const;

/** A collapsed branch's chip: its step count and an Expand button. */
export const CHIP = { width: 168, height: 40 } as const;

export function sizeOf(kind: StepCardData['kind']): { width: number; height: number } {
  return kind === 'end' ? PILL : kind === 'stop' ? STOP : kind === 'collapsed' ? CHIP : CARD;
}

// graphlib types node labels as any; check the one thing layout relies on.
function isPoint(value: unknown): value is { x: number; y: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'x' in value &&
    'y' in value &&
    typeof value.x === 'number' &&
    typeof value.y === 'number'
  );
}

interface Box {
  x: number;
  y: number;
  readonly width: number;
  readonly height: number;
}

function reachable(from: string, out: ReadonlyMap<string, readonly string[]>): Set<string> {
  const seen = new Set<string>();
  const stack = [from];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(out.get(id) ?? []));
  }
  return seen;
}

const centre = (ids: ReadonlySet<string>, boxes: ReadonlyMap<string, Box>): number => {
  let sum = 0;
  for (const id of ids) {
    const b = boxes.get(id);
    if (b !== undefined) sum += b.x + b.width / 2;
  }
  return sum / ids.size;
};

interface Fork {
  readonly id: string;
  readonly onlyYes: ReadonlySet<string>;
  readonly onlyNo: ReadonlySet<string>;
}

const yesIsLeft = (f: Fork, boxes: ReadonlyMap<string, Box>): boolean =>
  centre(f.onlyYes, boxes) <= centre(f.onlyNo, boxes);

/** Mirrors a fork's two branches inside the span they share; false when another card sits there. */
function mirror(f: Fork, boxes: Map<string, Box>): boolean {
  const moving = [...f.onlyYes, ...f.onlyNo].flatMap((n) => {
    const box = boxes.get(n);
    return box === undefined ? [] : [box];
  });
  const left = Math.min(...moving.map((m) => m.x));
  const right = Math.max(...moving.map((m) => m.x + m.width));
  const top = Math.min(...moving.map((m) => m.y));
  const bottom = Math.max(...moving.map((m) => m.y + m.height));
  const blocked = [...boxes].some(
    ([n, box]) =>
      !f.onlyYes.has(n) &&
      !f.onlyNo.has(n) &&
      box.x < right &&
      box.x + box.width > left &&
      box.y < bottom &&
      box.y + box.height > top,
  );
  if (blocked) return false;
  for (const box of moving) box.x = left + right - (box.x + box.width);
  return true;
}

const copy = (boxes: ReadonlyMap<string, Box>): Map<string, Box> =>
  new Map([...boxes].map(([id, b]) => [id, { ...b }]));

/**
 * Tries each fork top-down on a copy. A mirror also flips every fork nested inside it, so the
 * nested forks are put right again on the copy, greedily and without backtracking, and the
 * mirror is kept only if no fork that already had Yes on the left loses it. So dagre's Yes-left
 * order is never undone, and each try costs one pass over the nested forks rather than a
 * search (a full search was exponential in the nesting depth).
 */
function settle(forks: readonly Fork[], boxes: Map<string, Box>): void {
  for (const fork of forks) {
    if (yesIsLeft(fork, boxes)) continue;
    const trial = copy(boxes);
    if (!mirror(fork, trial)) continue;
    for (const inner of forks)
      if (fork.onlyYes.has(inner.id) || fork.onlyNo.has(inner.id))
        if (!yesIsLeft(inner, trial)) mirror(inner, trial);
    const kept = forks.every((f) => !yesIsLeft(f, boxes) || yesIsLeft(f, trial));
    if (kept) for (const [id, b] of trial) boxes.set(id, b);
  }
}

/** Past this many conditions the pass is skipped: each try checks every fork, so it grows as the square. */
export const MAX_FORKS = 100;

/**
 * Puts each condition's Yes branch left of its No branch (REQ-315), top-down, by mirroring the
 * two branches inside the span they take up. Only when the branches reach no card in common and
 * no other card sits in that span; otherwise dagre's order stands, since a swap could overlap
 * cards or tangle the links where the branches meet.
 */
function yesLeft(edges: readonly GraphEdge[], boxes: Map<string, Box>): void {
  const out = new Map<string, string[]>();
  for (const e of edges) {
    if (e.data?.back === true) continue;
    out.set(e.source, [...(out.get(e.source) ?? []), e.target]);
  }
  const branches = new Map<string, { yes?: string; no?: string }>();
  for (const e of edges) {
    const branch = e.data?.branch;
    if (branch === undefined || e.data?.back === true) continue;
    const pair = branches.get(e.source) ?? {};
    branches.set(
      e.source,
      branch === 'Yes' ? { ...pair, yes: e.target } : { ...pair, no: e.target },
    );
  }
  const forks: Fork[] = [];
  for (const [id, { yes, no }] of branches) {
    if (yes === undefined || no === undefined) continue;
    const onlyYes = reachable(yes, out);
    const onlyNo = reachable(no, out);
    if ([...onlyYes].some((n) => onlyNo.has(n))) continue;
    forks.push({ id, onlyYes, onlyNo });
  }
  forks.sort((a, b) => (boxes.get(a.id)?.y ?? 0) - (boxes.get(b.id)?.y ?? 0));
  if (forks.length <= MAX_FORKS) settle(forks, boxes);
}

/**
 * Top-to-bottom positions from dagre, Yes branches on the left. Back edges stay out, so a loop
 * doesn't pull its target below the step that returns to it.
 */
export function layoutGraph(graph: Graph, direction: FlowDirection = 'TB'): Graph {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: direction, nodesep: 40, ranksep: direction === 'LR' ? 72 : 56 });
  g.setDefaultEdgeLabel(() => ({}));
  // A fresh label per node: dagre writes x and y into it.
  for (const node of graph.nodes) g.setNode(node.id, { ...sizeOf(node.data.kind) });
  for (const edge of graph.edges) if (edge.data?.back !== true) g.setEdge(edge.source, edge.target);
  dagre.layout(g);
  const boxes = new Map<string, Box>();
  for (const node of graph.nodes) {
    const at: unknown = g.node(node.id);
    if (!isPoint(at)) throw new Error(`dagre left node ${node.id} without a position`);
    const size = sizeOf(node.data.kind);
    // dagre gives the centre; React Flow places by the top-left corner.
    boxes.set(node.id, { ...size, x: at.x - size.width / 2, y: at.y - size.height / 2 });
  }
  // Left to right, Yes goes above No: the same pass on the boxes turned on their side.
  if (direction === 'LR') {
    const turned = new Map([...boxes].map(([id, b]) => [id, turn(b)]));
    yesLeft(graph.edges, turned);
    for (const [id, b] of turned) boxes.set(id, turn(b));
  } else yesLeft(graph.edges, boxes);
  const nodes: StepNode[] = graph.nodes.map((node) => {
    const box = boxes.get(node.id) ?? { x: 0, y: 0, ...sizeOf(node.data.kind) };
    return { ...node, width: box.width, height: box.height, position: { x: box.x, y: box.y } };
  });
  return { nodes, edges: withLanes(nodes, graph.edges, direction) };
}

/** A box with its axes swapped, so a top-to-bottom pass works on a left-to-right layout. */
function turn(b: Box): Box {
  return { x: b.y, y: b.x, width: b.height, height: b.width };
}

/**
 * Gives each loop its own return lane right of every card, so none runs behind one. The canvas
 * calls it again as cards are dragged, so a lane stays clear of a card moved past it.
 */
export function withLanes(
  nodes: readonly StepNode[],
  edges: readonly GraphEdge[],
  direction: FlowDirection = 'TB',
): GraphEdge[] {
  const right = Math.max(...nodes.map((n) => n.position.x + (n.width ?? CARD.width)));
  const bottom = Math.max(...nodes.map((n) => n.position.y + (n.height ?? CARD.height)));
  let lane = 0;
  return edges.map((edge) => {
    if (edge.data?.back !== true) return edge;
    lane += 1;
    return {
      ...edge,
      data:
        direction === 'LR'
          ? { ...edge.data, laneY: bottom + 16 + lane * 16 }
          : { ...edge.data, laneX: right + 16 + lane * 16 },
    };
  });
}
