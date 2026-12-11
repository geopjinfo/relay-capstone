import { describe, expect, it } from 'vitest';
import { branchKey, collapse, foldGroups, groupFoldKey } from '../../../src/builder/collapse.js';
import { buildGraph, TRIGGER_ID } from '../../../src/builder/graph-model.js';
import { definitionOf } from '../../support/definitions.js';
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

  it("REQ-315: a folded group's link out names its target card, not the card's id", () => {
    const shown = foldGroups(buildGraph(definitionOf([['a', 'notify', 'absent']])), [intake], {
      a: 'g1',
    });
    const out = shown.edges.filter((e) => e.source === chip);
    expect(out.map((e) => e.ariaLabel)).toEqual(['Group Intake, folded, to missing absent']);
  });

  it('REQ-326: an open group, or one with no drawn step, changes nothing', () => {
    expect(foldGroups(graph, [{ ...intake, collapsed: false }], { classify: 'g1' })).toBe(graph);
    expect(foldGroups(graph, [intake], { gone: 'g1' })).toBe(graph);
  });
});

describe('foldGroups with branch folds (REQ-326 part five)', () => {
  it('REQ-326: links in are drawn once per source and branch', () => {
    const shown = foldGroups(graph, [intake], { refund_gate: 'g1', notify_support: 'g1' });
    const into = shown.edges
      .filter((e) => e.target === chip)
      .map((e) => [e.source, e.data?.branch]);
    expect(into).toEqual([
      ['route', 'Yes'],
      ['route', 'No'],
    ]);
  });

  it("REQ-326: a step a folded branch already hides isn't counted on the group's card", () => {
    const branches = collapse(graph, new Set([branchKey('route', 'Yes')]));
    const shown = foldGroups(branches, [intake], { refund_gate: 'g1', notify_support: 'g1' });
    const card = shown.nodes.find((n) => n.id === chip);
    expect(card?.data.hidden).toBe(1);
  });
});
