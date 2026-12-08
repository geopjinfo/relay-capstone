import type { GraphEdge, StepNode } from './graph-model.js';

/** What the latest edit that moved cards changed, for the canvas's glide (REQ-355). */
export interface Settle {
  /** Counts the edits that moved cards, so the canvas can tell a new one from the last. */
  readonly n: number;
  /** Cards that weren't on the canvas before the edit: they fade in where they land. */
  readonly cards: ReadonlySet<string>;
  /** Links that weren't there before, by `linkKey`: they draw themselves in. */
  readonly links: ReadonlySet<string>;
  /** A card already on the canvas moved, so the links hide for the glide. */
  readonly glide: boolean;
}

export const STILL: Settle = { n: 0, cards: new Set(), links: new Set(), glide: false };

/**
 * An edge keeps its id when its source and branch stay, even if its target changes, so a link
 * is only the same link when both match.
 */
export function linkKey(edge: Pick<GraphEdge, 'id' | 'target'>): string {
  return `${edge.id}\u0000${edge.target}`;
}

/**
 * The settle after the canvas's cards go from `before` to `after` by an edit, not a drag. Only
 * an edit that moves, adds or removes a card counts: one that just reloads a badge leaves `prev`
 * as it is, so the links don't blink for nothing.
 */
export function settleAfter(
  prev: Settle,
  before: { nodes: readonly StepNode[]; edges: readonly GraphEdge[] },
  after: { nodes: readonly StepNode[]; edges: readonly GraphEdge[] },
): Settle {
  const was = new Map(before.nodes.map((n) => [n.id, n.position]));
  const cards = new Set(after.nodes.filter((n) => !was.has(n.id)).map((n) => n.id));
  const removed = before.nodes.length !== after.nodes.length - cards.size;
  const moved = after.nodes.some((n) => {
    const p = was.get(n.id);
    return p !== undefined && (p.x !== n.position.x || p.y !== n.position.y);
  });
  if (cards.size === 0 && !removed && !moved) return prev;
  const had = new Set(before.edges.map(linkKey));
  return {
    n: prev.n + 1,
    cards,
    links: new Set(after.edges.map(linkKey).filter((k) => !had.has(k))),
    glide: moved,
  };
}
