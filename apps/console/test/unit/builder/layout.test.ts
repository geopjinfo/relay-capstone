import { describe, expect, it } from 'vitest';
import { buildGraph, TRIGGER_ID } from '../../../src/builder/graph-model.js';
import { CARD, layoutGraph } from '../../../src/builder/layout.js';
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
      expect(node.width).toBe(CARD.width);
      expect(node.height).toBe(CARD.height);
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
});
