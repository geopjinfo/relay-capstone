import type { Graph } from './model.js';

/** A card's size; the recorder lays cards out on a grid wider and taller than this. */
export const CARD = { width: 140, height: 48 } as const;

export interface CardShape {
  /** The workflow node it stands for; null for the trigger card. */
  readonly node: string | null;
  readonly title: string;
  readonly label: string;
  readonly x: number;
  readonly y: number;
}

export interface EdgeShape {
  readonly edge: string;
  readonly d: string;
}

export interface GraphShapes {
  readonly width: number;
  readonly height: number;
  readonly cards: readonly CardShape[];
  readonly edges: readonly EdgeShape[];
}

/**
 * What the page draws for a graph: the trigger card at the left, each node's card where the
 * recorder put it, and right-angle edges. Pure, so the static page and the script agree.
 */
export function shapesOf(graph: Graph): GraphShapes {
  const entry = graph.nodes.find((n) => n.id === graph.entry);
  const trigger: CardShape = {
    node: null,
    title: 'Webhook',
    label: 'Trigger',
    x: 0,
    y: entry?.y ?? 0,
  };
  const cards: CardShape[] = [
    trigger,
    ...graph.nodes.map((n) => ({ node: n.id, title: n.id, label: n.label, x: n.x, y: n.y })),
  ];
  const at = new Map(cards.map((c) => [c.node ?? '', c]));
  const path = (from: CardShape, to: CardShape): string => {
    const mid = CARD.height / 2;
    if (from.y === to.y)
      return `M${String(from.x + CARD.width)} ${String(from.y + mid)} H${String(to.x)}`;
    // Down to a branch: leave from the bottom. Back up to a shared step: leave from the side and
    // climb in the gap between columns, so the line never crosses a card.
    if (to.y > from.y)
      return `M${String(from.x + CARD.width / 2)} ${String(from.y + CARD.height)} V${String(to.y + mid)} H${String(to.x)}`;
    const gap = to.x - 15;
    return `M${String(from.x + CARD.width)} ${String(from.y + mid)} H${String(gap)} V${String(to.y + mid)} H${String(to.x)}`;
  };
  const edges: EdgeShape[] = [
    ...(entry === undefined
      ? []
      : [{ edge: `>${graph.entry}`, d: path(trigger, at.get(graph.entry) ?? trigger) }]),
    ...graph.edges.flatMap(({ from, to }) => {
      const a = at.get(from);
      const b = at.get(to);
      return a === undefined || b === undefined ? [] : [{ edge: `${from}>${to}`, d: path(a, b) }];
    }),
  ];
  return {
    width: Math.max(...cards.map((c) => c.x + CARD.width)) + 2,
    height: Math.max(...cards.map((c) => c.y + CARD.height)) + 2,
    cards,
    edges,
  };
}

const SVG = 'http://www.w3.org/2000/svg';

/** Draws the graph into the page's SVG, replacing what was there. */
export function drawGraph(svg: SVGSVGElement, graph: Graph): void {
  const shapes = shapesOf(graph);
  svg.setAttribute('viewBox', `0 0 ${String(shapes.width)} ${String(shapes.height)}`);
  const make = <K extends keyof SVGElementTagNameMap>(
    tag: K,
    attrs: Readonly<Record<string, string>>,
  ): SVGElementTagNameMap[K] => {
    const el = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    return el;
  };
  const children: SVGElement[] = shapes.edges.map((e) =>
    make('path', { class: 'dag-edge', 'data-edge': e.edge, d: e.d }),
  );
  for (const card of shapes.cards) {
    const g = make('g', {
      class: 'dag-node',
      ...(card.node === null ? { 'data-state': 'done' } : { 'data-node': card.node }),
    });
    g.append(
      make('rect', {
        x: String(card.x + 1),
        y: String(card.y + 1),
        width: String(CARD.width),
        height: String(CARD.height),
      }),
    );
    const title = make('text', { x: String(card.x + 11), y: String(card.y + 21) });
    title.textContent = card.title;
    const label = make('text', { class: 'kind', x: String(card.x + 11), y: String(card.y + 39) });
    label.textContent = card.label;
    g.append(title, label);
    children.push(g);
  }
  svg.replaceChildren(...children);
}
