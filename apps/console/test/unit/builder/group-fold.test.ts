import { describe, expect, it } from 'vitest';
import { foldGroups, groupFoldKey } from '../../../src/builder/collapse.js';
import { buildGraph, TRIGGER_ID } from '../../../src/builder/graph-model.js';
import { workflowFor } from '../../support/fixtures.js';

const graph = buildGraph(workflowFor('wf_support_triage').definition);
const chip = groupFoldKey('g1');
const intake = { id: 'g1', name: 'Intake', collapsed: true };

describe('foldGroups (REQ-326 part five)', () => {
  it('REQ-326: a folded group is one chip; links in and out meet the chip, links inside go', () => {
    const shown = foldGroups(graph, [intake], { classify: 'g1', route: 'g1' });
    const ids = shown.nodes.map((n) => n.id);
    expect(ids).not.toContain('classify');
    expect(ids).not.toContain('route');
    const card = shown.nodes.find((n) => n.id === chip);
    expect(card?.data).toMatchObject({ kind: 'collapsed', group: 'Intake', hidden: 2 });
    const links = shown.edges.map((e) => [e.source, e.target, e.data?.branch ?? '']);
    expect(links).toContainEqual([TRIGGER_ID, chip, '']);
    expect(links).toContainEqual([chip, 'refund_gate', 'Yes']);
    expect(links).toContainEqual([chip, 'notify_support', 'No']);
    expect(shown.edges.some((e) => e.source === 'classify' || e.target === 'route')).toBe(false);
  });

  it('REQ-326: an open group, or one with no drawn step, changes nothing', () => {
    expect(foldGroups(graph, [{ ...intake, collapsed: false }], { classify: 'g1' })).toBe(graph);
    expect(foldGroups(graph, [intake], { gone: 'g1' })).toBe(graph);
  });
});
