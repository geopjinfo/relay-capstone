import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import type { NodeDef, WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  approvalWitness,
  buildGraph,
  dominators,
  fewestStepsToEnd,
  reachableAvoiding,
  reachableFrom,
} from '../../../src/validate/graph.js';
import { lintDefinition } from '../../../src/validate/lint-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));

const def = (entry: string, nodes: NodeDef[]): WorkflowDefinition => ({
  id: 'wf_graph',
  name: 'Graph',
  trigger: { type: 'manual' },
  entry,
  limits: { max_steps: 10, timeout_seconds: 60, max_ai_tokens: 0 },
  nodes,
});
const notify = (id: string, next: string | null): NodeDef => ({
  id,
  type: 'notify',
  params: { channel: 'chat', to: '#x', message: 'm' },
  next,
});
const refund = (id: string, next: string | null): NodeDef => ({
  id,
  type: 'order_action',
  params: { action: 'refund', order_id: 'o' },
  next,
});
const gate = (id: string, next: string | null): NodeDef => ({
  id,
  type: 'approval',
  params: { message: 'ok?' },
  next,
});
const branch = (id: string, onTrue: string | null, onFalse: string | null): NodeDef => ({
  id,
  type: 'condition',
  params: { left: 'a', op: 'equals', right: 'b' },
  on_true: onTrue,
  on_false: onFalse,
});

describe('definition graph (REQ-312)', () => {
  it('REQ-312: an id names its first node and an edge to an unknown id goes nowhere', () => {
    const g = buildGraph(def('a', [notify('a', 'ghost'), notify('a', null), notify('b', 'a')]));
    expect(g.byId.get('a')).toBe(0);
    expect(g.next[0]).toEqual([]);
    expect(g.ends).toEqual([false, true, false]);
  });

  it('REQ-312: an unknown entry reaches nothing, has no dominators, no shortest run and no witness', () => {
    const d = def('ghost', [refund('a', null)]);
    const g = buildGraph(d);
    expect(g.entry).toBeUndefined();
    expect(reachableAvoiding(g, 0).size).toBe(0);
    expect(dominators(g).size).toBe(0);
    expect(fewestStepsToEnd(g)).toBeNull();
    expect(approvalWitness(d, catalog, 'approval_path_missing', 0)).toBeNull();
  });

  it('REQ-312: reachability counts cycles once and stops before the avoided node', () => {
    const g = buildGraph(def('a', [notify('a', 'b'), notify('b', 'a'), notify('c', null)]));
    expect([...reachableFrom(g, 0, false)].sort()).toEqual([0, 1]);
    expect([...reachableFrom(g, 0, true)].sort()).toEqual([0, 1]);
    expect([...reachableAvoiding(g, 1)]).toEqual([0]);
    expect(reachableAvoiding(g, 0).size).toBe(0);
  });

  it('REQ-312: a diamond joins at its merge node, so only entry and the node dominate it', () => {
    const g = buildGraph(
      def('c', [branch('c', 'l', 'r'), notify('l', 'm'), notify('r', 'm'), notify('m', null)]),
    );
    const dom = dominators(g);
    expect([...(dom.get(3) ?? [])].sort()).toEqual([0, 3]);
    expect([...(dom.get(1) ?? [])].sort()).toEqual([0, 1]);
  });

  it('REQ-312: a loop with no way out has no shortest run to an end', () => {
    const g = buildGraph(def('a', [notify('a', 'b'), notify('b', 'a')]));
    expect(fewestStepsToEnd(g)).toBeNull();
    const ends = buildGraph(def('a', [notify('a', 'b'), notify('b', null)]));
    expect(fewestStepsToEnd(ends)).toBe(2);
  });

  it('REQ-312: the witness for a spent approval walks gate, first refund, then the second', () => {
    const d = def('g', [gate('g', 'r1'), refund('r1', 'r2'), refund('r2', null)]);
    expect(approvalWitness(d, catalog, 'approval_already_used', 2)).toEqual(['g', 'r1', 'r2']);
    expect(approvalWitness(d, catalog, 'approval_path_missing', 2)).toBeNull();
    expect(approvalWitness(d, catalog, 'approval_already_used', 1)).toBeNull();
  });
});

describe('template lint edges (REQ-312)', () => {
  const ai = (id: string, schema: unknown, next: string | null): NodeDef => ({
    id,
    type: 'ai',
    params: { prompt: 'p', output_schema: schema },
    next,
  });
  const say = (id: string, message: string): NodeDef => ({
    id,
    type: 'notify',
    params: { channel: 'chat', to: '#x', message },
    next: null,
  });
  const codes = (d: WorkflowDefinition) => lintDefinition(d).map((f) => f.code);

  it('REQ-312: an unknown entry or an unknown source node adds no template finding', () => {
    expect(codes(def('ghost', [say('a', '{{nodes.a.output.x}}')]))).toEqual([]);
    expect(codes(def('a', [say('a', '{{nodes.ghost.output.x}}')]))).toEqual([]);
  });

  it('REQ-312: an ai node with properties {} answers with no fields', () => {
    const d = def('m', [
      ai('m', { type: 'object', properties: {} }, 'n'),
      say('n', '{{nodes.m.output.x}} and {{nodes.m.output.x}}'),
    ]);
    const found = lintDefinition(d).filter((f) => f.code === 'template_unknown_field');
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain('no fields');
  });

  it('REQ-312: no field check when the schema lists no properties or the template reads the whole output', () => {
    const open = def('m', [ai('m', { type: 'object' }, 'n'), say('n', '{{nodes.m.output.x}}')]);
    expect(codes(open)).toEqual([]);
    const notObject = def('m', [ai('m', true, 'n'), say('n', '{{nodes.m.output}}')]);
    expect(codes(notObject)).toEqual([]);
  });
});
