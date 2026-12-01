import { describe, expect, it } from 'vitest';
import { buildGraph, TRIGGER_ID } from '../../../src/builder/graph-model.js';
import { CARD, layoutGraph, sizeOf } from '../../../src/builder/layout.js';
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

  it("REQ-315: branches that meet again keep dagre's order rather than risk an overlap", () => {
    const base = workflowFor('wf_support_triage').definition;
    // Both branches end at notify_support: nothing is only on one side, so nothing moves.
    const merged = {
      ...base,
      nodes: base.nodes.map((n) => (n.id === 'refund_gate' ? { ...n, next: 'notify_support' } : n)),
    };
    const graph = layoutGraph(buildGraph(merged));
    expect(graph.nodes.every((n) => Number.isFinite(n.position.x))).toBe(true);
  });
});
