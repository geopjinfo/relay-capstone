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

const marks = (from: WorkflowDefinition, to: WorkflowDefinition) =>
  Object.fromEntries(
    diffGraph(from, to)
      .graph.nodes.filter((n) => n.data.diff !== undefined)
      .map((n) => [n.id, n.data.diff]),
  );

const edgeMarks = (from: WorkflowDefinition, to: WorkflowDefinition) =>
  diffGraph(from, to)
    .graph.edges.filter((e) => e.data?.diff !== undefined)
    .map((e) => `${e.source} > ${e.target} ${e.data?.diff ?? ''}`)
    .sort();

describe('version diff graph (REQ-325)', () => {
  it('REQ-325: added, changed and removed steps are marked, and removed ones stay as ghosts', () => {
    expect(marks(FROM, TO)).toEqual({ classify: 'changed', check: 'added', refund: 'removed' });
    const ghost = diffGraph(FROM, TO).graph.nodes.find((n) => n.id === 'refund');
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
      (e) => e.source === 'route' && e.target === 'refund',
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
});
