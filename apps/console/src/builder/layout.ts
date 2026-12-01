import dagre from '@dagrejs/dagre';
import type { Graph } from './graph-model.js';

/** Every card's size: fixed, so layout needs no measuring pass. */
export const CARD = { width: 224, height: 88 } as const;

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

/**
 * Top-to-bottom positions from dagre. Back edges stay out, so a loop doesn't pull its target
 * below the step that returns to it.
 */
export function layoutGraph(graph: Graph): Graph {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: 'TB', nodesep: 40, ranksep: 56 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const node of graph.nodes) g.setNode(node.id, { width: CARD.width, height: CARD.height });
  for (const edge of graph.edges) if (edge.data?.back !== true) g.setEdge(edge.source, edge.target);
  dagre.layout(g);
  const nodes = graph.nodes.map((node) => {
    const at: unknown = g.node(node.id);
    if (!isPoint(at)) throw new Error(`dagre left node ${node.id} without a position`);
    // dagre gives the centre; React Flow places by the top-left corner.
    return {
      ...node,
      width: CARD.width,
      height: CARD.height,
      position: { x: at.x - CARD.width / 2, y: at.y - CARD.height / 2 },
    };
  });
  // Loops return up a lane right of every card, one lane each, so they never run behind one.
  const right = Math.max(...nodes.map((n) => n.position.x + CARD.width));
  let lane = 0;
  const edges = graph.edges.map((edge) => {
    if (edge.data?.back !== true) return edge;
    lane += 1;
    return { ...edge, data: { ...edge.data, laneX: right + 16 + lane * 16 } };
  });
  return { nodes, edges };
}
