import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { diffGraph } from '../../../src/builder/diff-graph.js';
import { TRIGGER_ID } from '../../../src/builder/graph-model.js';
import { workflowFor } from '../../support/fixtures.js';

const base = workflowFor('wf_support_triage').definition;

function def(nodes: WorkflowDefinition['nodes'], over: Partial<WorkflowDefinition> = {}) {
  return { ...base, entry: nodes[0]?.id ?? '', nodes, ...over };
}

const FROM = def([
  { id: 'classify', type: 'ai', params: { prompt: 'Sort it' }, next: 'route' },
  { id: 'route', type: 'condition', params: { left: 'a' }, on_true: 'refund', on_false: 'tell' },
  { id: 'refund', type: 'order_action', params: { action: 'refund' }, next: 'tell' },
  { id: 'tell', type: 'notify', params: { message: 'Done' }, next: null },
]);

const TO = def([
  { id: 'classify', type: 'ai', params: { prompt: 'Sort it well' }, next: 'route' },
  { id: 'route', type: 'condition', params: { left: 'a' }, on_true: 'check', on_false: 'tell' },
  { id: 'check', type: 'approval', params: { message: 'OK?' }, next: 'tell' },
  { id: 'tell', type: 'notify', params: { message: 'Done' }, next: null },
]);

// Cards by what they show: a step's id, the trigger's card id, a pill's kind.
const named = (graph: ReturnType<typeof diffGraph>['graph']) => {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return (cardId: string): string => {
    const n = byId.get(cardId);
    if (cardId === TRIGGER_ID || n === undefined) return cardId;
    return n.data.kind === 'step' || n.data.kind === 'missing' ? n.data.label : n.data.kind;
  };
};

const marks = (from: WorkflowDefinition, to: WorkflowDefinition) => {
  const { graph } = diffGraph(from, to);
  const name = named(graph);
  return Object.fromEntries(
    graph.nodes.filter((n) => n.data.diff !== undefined).map((n) => [name(n.id), n.data.diff]),
  );
};

const edgeMarks = (from: WorkflowDefinition, to: WorkflowDefinition) => {
  const { graph } = diffGraph(from, to);
  const name = named(graph);
  return graph.edges
    .filter((e) => e.data?.diff !== undefined)
    .map((e) => `${name(e.source)} > ${name(e.target)} ${e.data?.diff ?? ''}`)
    .sort();
};

describe('version diff graph (REQ-325)', () => {
  it('REQ-325: added, changed and removed steps are marked, and removed ones stay as ghosts', () => {
    expect(marks(FROM, TO)).toEqual({ classify: 'changed', check: 'added', refund: 'removed' });
    const ghost = diffGraph(FROM, TO).graph.nodes.find((n) => n.data.label === 'refund');
    expect(ghost?.data).toMatchObject({ kind: 'step', type: 'order_action', diff: 'removed' });
    expect(diffGraph(FROM, TO).counts).toEqual({
      added: 1,
      removed: 1,
      changed: 1,
      edgesAdded: 2,
      edgesRemoved: 2,
    });
  });

  it('REQ-325: edges only the new side has are added; the old side’s are drawn as removed', () => {
    expect(edgeMarks(FROM, TO)).toEqual([
      'check > tell added',
      'refund > tell removed',
      'route > check added',
      'route > refund removed',
    ]);
    const removed = diffGraph(FROM, TO).graph.edges.find(
      (e) => e.source === 'route' && e.ariaLabel?.startsWith('route to refund') === true,
    );
    expect(removed?.className).toContain('graph-edge-removed');
    expect(removed?.ariaLabel).toBe('route to refund, Yes, removed');
    expect(removed?.label).toBe('Yes');
  });

  it('REQ-325: only a new way out is an edge change, not a changed step; key order is no change', () => {
    const from = def([
      { id: 'a', type: 'notify', params: { message: 'x', channel: 'c' }, next: 'b' },
      { id: 'b', type: 'notify', params: { message: 'y' }, next: null },
      { id: 'c', type: 'notify', params: { message: 'z' }, next: null },
    ]);
    const to = def([
      { id: 'a', type: 'notify', params: { channel: 'c', message: 'x' }, next: 'c' },
      { id: 'b', type: 'notify', params: { message: 'y' }, next: null },
      { id: 'c', type: 'notify', params: { message: 'z' }, next: null },
    ]);
    expect(marks(from, to)).toEqual({});
    expect(edgeMarks(from, to)).toEqual(['a > b removed', 'a > c added']);
  });

  it('REQ-325: a new entry and a changed trigger are marked on the trigger card and its edge', () => {
    const to = { ...FROM, entry: 'route', trigger: { type: 'manual' } };
    expect(marks(FROM, to)).toEqual({ [TRIGGER_ID]: 'changed' });
    expect(edgeMarks(FROM, to)).toEqual([
      `${TRIGGER_ID} > classify removed`,
      `${TRIGGER_ID} > route added`,
    ]);
    expect(diffGraph(FROM, to).counts.changed).toBe(0);
  });

  it('REQ-325: the same definition on both sides has no marks', () => {
    expect(marks(FROM, structuredClone(FROM))).toEqual({});
    expect(edgeMarks(FROM, structuredClone(FROM))).toEqual([]);
  });

  it('REQ-325: a link the newer side left dangling draws as missing, not into the ghost', () => {
    const from = def([
      { id: 'a', type: 'notify', params: {}, next: 'b' },
      { id: 'b', type: 'notify', params: {}, next: null },
    ]);
    const to = def([{ id: 'a', type: 'notify', params: {}, next: 'b' }]);
    const { graph } = diffGraph(from, to);
    const kinds = graph.nodes.filter((n) => n.data.label === 'b').map((n) => n.data.kind);
    expect(kinds.sort()).toEqual(['missing', 'step']);
    expect(marks(from, to)).toMatchObject({ b: 'removed' });
    expect(graph.edges.some((e) => e.ariaLabel?.includes('\u0000') === true)).toBe(false);
  });

  it('REQ-325: a removed approval counts one way, not its End or Run stops pills', () => {
    const from = def([
      { id: 'a', type: 'notify', params: {}, next: 'g' },
      { id: 'g', type: 'approval', params: { message: 'ok?' }, next: null },
    ]);
    const to = def([{ id: 'a', type: 'notify', params: {}, next: null }]);
    expect(diffGraph(from, to).counts).toMatchObject({ removed: 1, edgesRemoved: 1 });
    expect(marks(from, to)).toMatchObject({ g: 'removed', end: 'removed', stop: 'removed' });
    // The ghost's pills name it by its own id; a now ends too, with an unmarked pill.
    const pills = diffGraph(from, to).graph.nodes.filter(
      (n) => n.data.kind === 'end' || n.data.kind === 'stop',
    );
    expect(pills.map((n) => [n.data.after, n.data.diff ?? null])).toEqual([
      ['a', null],
      ['g', 'removed'],
      ['g', 'removed'],
    ]);
  });

  it('REQ-325: a removed loop is drawn in a loop lane and named as one', () => {
    const from = def([
      { id: 'a', type: 'notify', params: {}, next: 'b' },
      { id: 'b', type: 'notify', params: {}, next: 'a' },
    ]);
    const to = def([
      { id: 'a', type: 'notify', params: {}, next: 'b' },
      { id: 'b', type: 'notify', params: {}, next: null },
    ]);
    const loop = diffGraph(from, to).graph.edges.find((e) => e.data?.diff === 'removed');
    expect(loop).toMatchObject({ type: 'back', data: { back: true } });
    expect(loop?.ariaLabel).toBe('b to a, loops back, removed');
  });
});
