import { describe, expect, it } from 'vitest';
import { buildGraph, type Graph, TRIGGER_ID } from '../../../src/builder/graph-model.js';
import { CARD, layoutGraph, sizeOf, withLanes } from '../../../src/builder/layout.js';
import { definitionOf, type Row } from '../../support/definitions.js';
import { workflowFor } from '../../support/fixtures.js';

describe('builder layout', () => {
  it('REQ-249: dagre lays the graph top to bottom, every successor below its source', () => {
    const graph = layoutGraph(buildGraph(workflowFor('wf_support_triage').definition));
    const y = (id: string) => graph.nodes.find((n) => n.id === id)?.position.y ?? NaN;
    expect(y(TRIGGER_ID)).toBeLessThan(y('classify'));
    expect(y('classify')).toBeLessThan(y('route'));
    expect(y('route')).toBeLessThan(y('refund_gate'));
    expect(y('refund_gate')).toBeLessThan(y('issue_refund'));
    expect(y('route')).toBeLessThan(y('notify_support'));
    for (const node of graph.nodes) {
      expect(Number.isFinite(node.position.x)).toBe(true);
      expect(node.width).toBe(sizeOf(node.data.kind).width);
      expect(node.height).toBe(sizeOf(node.data.kind).height);
    }
  });

  it('REQ-249: back edges are left out of the layout, so a loop still reads top to bottom', () => {
    const graph = layoutGraph(buildGraph(workflowFor('wf_runaway').definition));
    const y = (id: string) => graph.nodes.find((n) => n.id === id)?.position.y ?? NaN;
    expect(y('check_order')).toBeLessThan(y('is_shipped'));
    expect(y('is_shipped')).toBeLessThan(y('hold'));
    const back = graph.edges.find((e) => e.source === 'hold');
    expect(back?.data?.back).toBe(true);
    expect(back?.type).toBe('back');
    // Its return lane is right of every card, so it never runs behind one.
    const right = Math.max(...graph.nodes.map((n) => n.position.x + CARD.width));
    expect(back?.data?.laneX).toBeGreaterThan(right);
    expect(graph.edges.filter((e) => e.data?.laneX !== undefined)).toEqual([back]);
  });

  it('REQ-315: a loop lane moves right of a card dragged past it', () => {
    const graph = layoutGraph(buildGraph(workflowFor('wf_runaway').definition));
    const dragged = graph.nodes.map((n) =>
      n.id === 'hold' ? { ...n, position: { ...n.position, x: n.position.x + 500 } } : n,
    );
    const hold = dragged.find((n) => n.id === 'hold');
    const lane = withLanes(dragged, graph.edges).find((e) => e.data?.back === true)?.data?.laneX;
    expect(lane).toBeGreaterThan((hold?.position.x ?? NaN) + CARD.width);
  });

  it("REQ-315: a condition's Yes branch sits left of its No branch", () => {
    for (const [wf, cond] of [
      ['wf_support_triage', 'route'],
      ['wf_runaway', 'is_shipped'],
      ['wf_expense_approval', 'is_large'],
    ] as const) {
      const graph = layoutGraph(buildGraph(workflowFor(wf).definition));
      const x = (id: string) => graph.nodes.find((n) => n.id === id)?.position.x ?? NaN;
      const yes = graph.edges.find((e) => e.source === cond && e.data?.branch === 'Yes');
      const no = graph.edges.find((e) => e.source === cond && e.data?.branch === 'No');
      expect(x(yes?.target ?? '')).toBeLessThan(x(no?.target ?? ''));
    }
  });

  it('REQ-315: cards never overlap after the Yes-left pass', () => {
    for (const seed of [
      'wf_support_triage',
      'wf_runaway',
      'wf_expense_approval',
      'wf_slow_fulfillment',
    ]) {
      const { nodes } = layoutGraph(buildGraph(workflowFor(seed).definition));
      for (const a of nodes)
        for (const b of nodes) {
          if (a === b) continue;
          const apart =
            a.position.x + (a.width ?? 0) <= b.position.x ||
            b.position.x + (b.width ?? 0) <= a.position.x ||
            a.position.y + (a.height ?? 0) <= b.position.y ||
            b.position.y + (b.height ?? 0) <= a.position.y;
          expect(apart).toBe(true);
        }
    }
  });

  it("REQ-315: branches that meet again keep dagre's order", () => {
    // y1 -> y2 -> m on Yes, n1 -> m on No: the branches share m, so neither side moves.
    const def = definitionOf([
      ['c', 'condition', 'y1', 'n1'],
      ['y1', 'notify', 'y2'],
      ['y2', 'notify', 'm'],
      ['n1', 'notify', 'm'],
      ['m', 'notify', null],
    ]);
    const graph = buildGraph(def);
    expect(layoutGraph(graph).nodes.map((n) => n.position)).toEqual(
      layoutGraph(withoutBranches(graph)).nodes.map((n) => n.position),
    );
  });

  it('REQ-315: mirroring a condition never undoes a nested condition dagre already had Yes-left', () => {
    // n1's mirror would flip n3 and n4; n3 can't be flipped back, as n2's End pill then sits in
    // its span, so n1 keeps dagre's order.
    const def = definitionOf([
      ['n0', 'notify', 'n1'],
      ['n1', 'condition', 'n2', 'n3'],
      ['n2', 'notify', null],
      ['n3', 'condition', null, 'n4'],
      ['n4', 'condition', null, 'n5'],
      ['n5', 'notify', null],
    ]);
    const graph = buildGraph(def);
    const plain = layoutGraph(withoutBranches(graph));
    const laid = layoutGraph(graph);
    for (const cond of ['n1', 'n3', 'n4'])
      if (yesIsLeft(graph, plain, cond)) expect(yesIsLeft(graph, laid, cond)).toBe(true);
    expect(yesIsLeft(graph, plain, 'n3')).toBe(true);
  });

  it('REQ-315: the Yes-left pass stays fast on a long chain of nested conditions', () => {
    // Each guard nests the next; every fifth turns the chain the other way. A search that
    // backtracked into nested conditions took 35 s on exactly these 40.
    const rows: Row[] = Array.from({ length: 40 }, (_, i) => {
      const next = i < 39 ? `g${String(i + 1)}` : null;
      return i % 5 === 4
        ? [`g${String(i)}`, 'condition', null, next]
        : [`g${String(i)}`, 'condition', next, null];
    });
    const started = performance.now();
    layoutGraph(buildGraph(definitionOf(rows)));
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

/** The same graph with no branch marks, so layout leaves dagre's order alone. */
function withoutBranches(graph: Graph): Graph {
  return {
    nodes: graph.nodes,
    edges: graph.edges.map((e) => ({
      ...e,
      data: { back: e.data?.back ?? false, taken: e.data?.taken ?? false },
    })),
  };
}

/** Whether cond's Yes target sits left of its No target in `laid`; `graph` marks the branches. */
function yesIsLeft(graph: Graph, laid: Graph, cond: string): boolean {
  const centre = (branch: 'Yes' | 'No') => {
    const target = graph.edges.find((e) => e.source === cond && e.data?.branch === branch)?.target;
    const node = laid.nodes.find((n) => n.id === target);
    return (node?.position.x ?? NaN) + (node?.width ?? 0) / 2;
  };
  return centre('Yes') < centre('No');
}

describe('left-to-right layout (REQ-249, D-2358)', () => {
  it('REQ-249: the workflow page graph reads left to right, every successor right of its source', () => {
    const graph = layoutGraph(buildGraph(workflowFor('wf_support_triage').definition), 'LR');
    const x = (id: string) => graph.nodes.find((n) => n.id === id)?.position.x ?? NaN;
    expect(x(TRIGGER_ID)).toBeLessThan(x('classify'));
    expect(x('classify')).toBeLessThan(x('route'));
    expect(x('route')).toBeLessThan(x('refund_gate'));
    expect(x('refund_gate')).toBeLessThan(x('issue_refund'));
  });

  it("REQ-249: left to right, a condition's Yes branch sits above its No branch, clear of every card", () => {
    for (const [wf, cond] of [
      ['wf_support_triage', 'route'],
      ['wf_runaway', 'is_shipped'],
      ['wf_expense_approval', 'is_large'],
    ] as const) {
      const graph = layoutGraph(buildGraph(workflowFor(wf).definition), 'LR');
      const y = (id: string) => graph.nodes.find((n) => n.id === id)?.position.y ?? NaN;
      const yes = graph.edges.find((e) => e.source === cond && e.data?.branch === 'Yes');
      const no = graph.edges.find((e) => e.source === cond && e.data?.branch === 'No');
      expect(y(yes?.target ?? '')).toBeLessThan(y(no?.target ?? ''));
      const boxes = graph.nodes.map((n) => ({
        x: n.position.x,
        y: n.position.y,
        w: n.width ?? 0,
        h: n.height ?? 0,
      }));
      for (const [i, a] of boxes.entries())
        for (const b of boxes.slice(i + 1))
          expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(
            false,
          );
    }
  });

  it('REQ-249: left to right, a loop returns along its own lane under every card', () => {
    const graph = layoutGraph(buildGraph(workflowFor('wf_runaway').definition), 'LR');
    const back = graph.edges.find((e) => e.data?.back === true);
    const bottom = Math.max(...graph.nodes.map((n) => n.position.y + (n.height ?? CARD.height)));
    expect(back?.data?.laneY).toBeGreaterThan(bottom);
    expect(back?.data?.laneX).toBeUndefined();
  });
});

describe('Run stops pill layout (REQ-512)', () => {
  it('REQ-512: the pill sits below its approval, clear of every card', () => {
    const graph = layoutGraph(buildGraph(workflowFor('wf_support_triage').definition));
    const pill = graph.nodes.find((n) => n.data.kind === 'stop');
    const gate = graph.nodes.find((n) => n.id === 'refund_gate');
    if (pill === undefined || gate === undefined) throw new Error('missing card');
    expect(pill.width).toBe(sizeOf('stop').width);
    expect(pill.position.y).toBeGreaterThan(gate.position.y);
    const box = (n: (typeof graph.nodes)[number]) => ({
      l: n.position.x,
      r: n.position.x + (n.width ?? CARD.width),
      t: n.position.y,
      b: n.position.y + (n.height ?? CARD.height),
    });
    const p = box(pill);
    for (const other of graph.nodes) {
      if (other === pill) continue;
      const o = box(other);
      expect(p.l < o.r && p.r > o.l && p.t < o.b && p.b > o.t, other.id).toBe(false);
    }
  });
});
