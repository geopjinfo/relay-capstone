import { describe, expect, it } from 'vitest';
import { BACK_IN, BACK_OUT, buildGraph, type Graph } from '../../../src/builder/graph-model.js';
import { adjacencyOf, branchKey, collapse, pruneCollapsed } from '../../../src/builder/collapse.js';
import { definitionOf } from '../../support/definitions.js';
import { workflowFor } from '../../support/fixtures.js';

const ids = (graph: Graph): string[] => graph.nodes.map((n) => n.id);
const node = (graph: Graph, id: string) => graph.nodes.find((n) => n.id === id);
const chipOf = (graph: Graph) => graph.nodes.find((n) => n.data.kind === 'collapsed');

describe('builder collapse', () => {
  it('REQ-315: a condition card says which branches can collapse, and by how many steps', () => {
    const graph = collapse(buildGraph(workflowFor('wf_support_triage').definition), new Set());
    expect(node(graph, 'route')?.data.foldable).toEqual({ Yes: 3, No: 1 });
    expect(node(graph, 'classify')?.data.foldable).toBeUndefined();
  });

  it('REQ-315: a collapsed branch folds into one chip naming its step count', () => {
    const full = buildGraph(workflowFor('wf_support_triage').definition);
    const graph = collapse(full, new Set([branchKey('route', 'Yes')]));
    for (const gone of ['refund_gate', 'issue_refund', 'notify_customer'])
      expect(ids(graph)).not.toContain(gone);
    expect(ids(graph)).toContain('notify_support');
    const chip = chipOf(graph);
    expect(chip?.data).toMatchObject({ label: '3 steps', branch: 'Yes', of: 'route', hidden: 3 });
    const into = graph.edges.filter((e) => e.target === chip?.id);
    expect(into).toHaveLength(1);
    expect(into[0]).toMatchObject({ source: 'route', label: 'Yes', data: { branch: 'Yes' } });
    // Every edge joins two cards still drawn.
    for (const e of graph.edges) {
      expect(ids(graph)).toContain(e.source);
      expect(ids(graph)).toContain(e.target);
    }
    // Only the open branch can still collapse.
    expect(node(graph, 'route')?.data.foldable).toEqual({ No: 1 });
  });

  it('REQ-315: a card the other branch also reaches stays drawn, linked from the chip', () => {
    const def = definitionOf([
      ['c', 'condition', 'y1', 'n1'],
      ['y1', 'notify', 'y2'],
      ['y2', 'notify', 'm'],
      ['n1', 'notify', 'm'],
      ['m', 'notify', null],
    ]);
    const graph = collapse(buildGraph(def), new Set([branchKey('c', 'Yes')]));
    expect(ids(graph)).toEqual(expect.arrayContaining(['c', 'n1', 'm']));
    expect(ids(graph)).not.toContain('y1');
    const chip = chipOf(graph);
    expect(chip?.data.label).toBe('2 steps');
    const out = graph.edges.filter((e) => e.source === chip?.id);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ target: 'm', data: { back: false } });
  });

  it('REQ-315: a disconnected condition cannot fold itself or either of its branches', () => {
    const full = buildGraph(
      definitionOf([
        ['entry', 'notify', null],
        ['c', 'condition', 'y', 'n'],
        ['y', 'notify', 'c'],
        ['n', 'notify', null],
      ]),
    );
    const open = collapse(full, new Set());
    expect(node(open, 'c')?.data.foldable).toEqual({});
    for (const branch of ['Yes', 'No'] as const) {
      const folded = collapse(full, new Set([branchKey('c', branch)]));
      expect(ids(folded)).toEqual(ids(full));
      expect(folded.edges).toEqual(full.edges);
    }
  });

  it('REQ-315: links from retained cards into a hidden branch reach the chip with their labels', () => {
    const full = buildGraph(
      definitionOf([
        ['c', 'condition', 'y', null],
        ['y', 'notify', null],
        ['loose', 'notify', 'y'],
        ['other', 'condition', 'y', 'y'],
      ]),
    );
    const graph = collapse(full, new Set([branchKey('c', 'Yes')]));
    const chip = chipOf(graph);
    expect(ids(graph)).toEqual(expect.arrayContaining(['loose', 'other']));
    expect(ids(graph)).not.toContain('y');
    expect(graph.edges.filter((edge) => edge.target === chip?.id)).toEqual([
      expect.objectContaining({ source: 'c', label: 'Yes' }),
      expect.objectContaining({ source: 'loose', type: 'smoothstep' }),
      expect.objectContaining({ source: 'other', label: 'Yes' }),
      expect.objectContaining({ source: 'other', label: 'No' }),
    ]);
  });

  it('REQ-315: an incoming back edge keeps its loop style and right-side handles on the chip', () => {
    const full = buildGraph(
      definitionOf([
        ['c', 'condition', 'y', null],
        ['y', 'notify', null],
        ['loose', 'condition', 'y', null],
      ]),
    );
    const incoming = full.edges.find((edge) => edge.source === 'loose' && edge.target === 'y');
    if (incoming === undefined) throw new Error('Missing incoming edge');
    const back = {
      ...incoming,
      type: 'back',
      className: 'graph-edge graph-edge-back',
      sourceHandle: BACK_OUT,
      targetHandle: BACK_IN,
      label: 'Yes: loop, the run stops at 20 steps',
      ariaLabel: 'loose to y, Yes, loops back',
      data: { back: true, taken: false, branch: 'Yes' as const },
    };
    const graph = collapse(
      { ...full, edges: full.edges.map((edge) => (edge === incoming ? back : edge)) },
      new Set([branchKey('c', 'Yes')]),
    );
    expect(graph.edges.find((edge) => edge.id === back.id)).toMatchObject({
      ...back,
      target: chipOf(graph)?.id,
      ariaLabel: 'loose to y, Yes, loops back, enters the collapsed Yes branch of c',
    });
  });

  it('REQ-315: a missing branch target stays visible and does not count as a step', () => {
    const full = buildGraph(
      definitionOf([
        ['c', 'condition', 'absent', 'n'],
        ['n', 'notify', null],
      ]),
    );
    const open = collapse(full, new Set());
    expect(node(open, 'c')?.data.foldable).toEqual({ No: 1 });
    const folded = collapse(full, new Set([branchKey('c', 'Yes')]));
    expect(folded.nodes.map((n) => n.data)).toContainEqual(
      expect.objectContaining({ kind: 'missing', label: 'absent' }),
    );
    expect(chipOf(folded)).toBeUndefined();
    expect(folded.edges).toEqual(full.edges);
  });

  it('REQ-315: a shared forward exit from a collapsed branch has no branch label', () => {
    const full = buildGraph(
      definitionOf([
        ['c', 'condition', 'inner', 'merge'],
        ['inner', 'condition', 'merge', 'merge'],
        ['merge', 'notify', null],
      ]),
    );
    const graph = collapse(full, new Set([branchKey('c', 'Yes')]));
    const chip = chipOf(graph);
    expect(chip?.data.label).toBe('1 step');
    const exits = graph.edges.filter((e) => e.source === chip?.id);
    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatchObject({ target: 'merge', data: { back: false } });
    expect(exits[0]?.label).toBeUndefined();
    expect(exits[0]?.data?.branch).toBeUndefined();
  });

  it('REQ-315: a loop out of a collapsed branch still returns, dashed, from the chip', () => {
    const definition = workflowFor('wf_runaway').definition;
    const graph = collapse(buildGraph(definition), new Set([branchKey('is_shipped', 'No')]));
    expect(ids(graph)).not.toContain('hold');
    const chip = chipOf(graph);
    expect(chip?.data.label).toBe('1 step');
    const loop = graph.edges.find((e) => e.source === chip?.id);
    expect(loop).toMatchObject({
      target: 'check_order',
      type: 'back',
      sourceHandle: BACK_OUT,
      targetHandle: BACK_IN,
      className: 'graph-edge graph-edge-back',
      label: `Loop: the run stops at ${String(definition.limits.max_steps)} steps`,
      data: { back: true },
    });
  });

  it('REQ-315: a branch folded inside another counts toward the outer chip', () => {
    const def = definitionOf([
      ['c', 'condition', 'c2', 'd'],
      ['c2', 'condition', 'a', 'b'],
      ['a', 'notify', null],
      ['b', 'notify', null],
      ['d', 'notify', null],
    ]);
    const full = buildGraph(def);
    const inner = collapse(full, new Set([branchKey('c2', 'Yes')]));
    expect(chipOf(inner)?.data.label).toBe('1 step');
    const both = collapse(full, new Set([branchKey('c2', 'Yes'), branchKey('c', 'Yes')]));
    const chips = both.nodes.filter((n) => n.data.kind === 'collapsed');
    expect(chips.map((n) => n.data.label)).toEqual(['3 steps']);
    expect(new Set(ids(both)).size).toBe(both.nodes.length);
  });

  it('REQ-315: an empty branch, only an End pill, has nothing to collapse', () => {
    const def = definitionOf([
      ['c', 'condition', null, 'n'],
      ['n', 'notify', null],
    ]);
    const graph = collapse(buildGraph(def), new Set([branchKey('c', 'Yes')]));
    expect(chipOf(graph)).toBeUndefined();
    expect(node(graph, 'c')?.data.foldable).toEqual({ No: 1 });
  });

  it("REQ-315: a chip's link out names its target card as the graph does, not the card's id", () => {
    const full = buildGraph(
      definitionOf([
        ['c', 'condition', 'y', 'absent'],
        ['y', 'notify', 'absent'],
      ]),
    );
    const graph = collapse(full, new Set([branchKey('c', 'Yes')]));
    const out = graph.edges.filter((e) => e.source === chipOf(graph)?.id);
    expect(out).toHaveLength(1);
    expect(out[0]?.target).toBe('\u0000missing:absent');
    expect(out[0]?.ariaLabel).toBe('Yes branch of c, hidden, to missing absent');
  });

  it("REQ-315: a duplicated condition id's later copy has no branch to collapse, so no button name repeats", () => {
    const full = buildGraph(
      definitionOf([
        ['a', 'notify', 'c'],
        ['c', 'condition', 'y', 'n'],
        ['y', 'notify', null],
        ['n', 'notify', null],
        ['c', 'condition', 'z', 'w'],
        ['z', 'notify', null],
        ['w', 'notify', null],
      ]),
    );
    const graph = collapse(full, new Set());
    // Every link into the id goes to its first card, so a copy is never on a path to fold.
    expect(node(graph, 'c')?.data.foldable).toEqual({ Yes: 1, No: 1 });
    expect(node(graph, '\u0000dup:c:1')?.data.foldable).toEqual({});
    expect(ids(collapse(full, new Set([branchKey('\u0000dup:c:1', 'Yes')])))).toEqual(ids(full));
  });

  it('REQ-315: the reachability map is built once per edge list and shared across calls', () => {
    const full = buildGraph(workflowFor('wf_support_triage').definition);
    const map = adjacencyOf(full.edges);
    expect(adjacencyOf(full.edges)).toBe(map);
    expect(map.get('route')?.map((e) => e.data?.branch)).toEqual(['Yes', 'No']);
    expect(adjacencyOf([...full.edges])).not.toBe(map);
  });

  it('REQ-316: an edit forgets a collapsed branch it emptied or removed', () => {
    const keys = new Set([
      branchKey('route', 'Yes'),
      branchKey('route', 'No'),
      branchKey('gone', 'Yes'),
    ]);
    const full = buildGraph(workflowFor('wf_support_triage').definition);
    expect([...pruneCollapsed(keys, full)]).toEqual([
      branchKey('route', 'Yes'),
      branchKey('route', 'No'),
    ]);
    const emptied = definitionOf([
      ['route', 'condition', 'y', null],
      ['y', 'notify', null],
    ]);
    expect([...pruneCollapsed(keys, buildGraph(emptied))]).toEqual([branchKey('route', 'Yes')]);
    // Yes pointed at a step the No branch also reaches owns nothing, so it's open again.
    const shared = definitionOf([
      ['route', 'condition', 'n', 'n'],
      ['n', 'notify', null],
    ]);
    expect([...pruneCollapsed(keys, buildGraph(shared))]).toEqual([]);
    // Yes looping back above the condition owns nothing either.
    const loop = definitionOf([
      ['a', 'notify', 'route'],
      ['route', 'condition', 'a', 'n'],
      ['n', 'notify', null],
    ]);
    expect([...pruneCollapsed(keys, buildGraph(loop))]).toEqual([branchKey('route', 'No')]);
    const unchanged = new Set([branchKey('route', 'Yes')]);
    expect(pruneCollapsed(unchanged, full)).toBe(unchanged);
  });
});

describe('collapse and the Rejected stub (REQ-512)', () => {
  it("REQ-512: folding a branch hides its approval's Run stops pill, and it counts no step", () => {
    const full = buildGraph(workflowFor('wf_support_triage').definition);
    expect(full.nodes.some((n) => n.data.kind === 'stop')).toBe(true);
    const graph = collapse(full, new Set([branchKey('route', 'Yes')]));
    expect(graph.nodes.some((n) => n.data.kind === 'stop')).toBe(false);
    expect(graph.edges.some((e) => e.data?.stub === true)).toBe(false);
    expect(graph.nodes.find((n) => n.data.kind === 'collapsed')?.data.hidden).toBe(3);
  });
});
