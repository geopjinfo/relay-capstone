import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import {
  connect,
  deleteSteps,
  freeId,
  insertStep,
  setEntry,
  setParam,
  setParams,
  type EditResult,
} from '../../../src/builder/edits.js';
import { buildGraph, TRIGGER_ID } from '../../../src/builder/graph-model.js';
import { definitionOf } from '../../support/definitions.js';
import { workflowFor } from '../../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;
const runaway = workflowFor('wf_runaway').definition;

function ok(result: EditResult): WorkflowDefinition {
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
  return result.definition;
}
const shape = (def: WorkflowDefinition) =>
  def.nodes.map((n) => [n.id, n.next ?? null, n.on_true ?? null, n.on_false ?? null]);
const node = (def: WorkflowDefinition, id: string) => def.nodes.find((n) => n.id === id);

describe('builder editing commands', () => {
  it('REQ-316: a command returns a new definition and leaves the one it was given alone', () => {
    const before = structuredClone(triage);
    ok(insertStep(triage, { from: 'classify', port: 'next' }, { type: 'delay' }));
    ok(deleteSteps(triage, ['route'], { route: 'keep_yes' }));
    ok(connect(triage, { from: 'notify_support', port: 'next' }, 'classify'));
    expect(triage).toEqual(before);
  });

  it('REQ-316: insert on an edge points its source at the new step and the step where it went', () => {
    const def = ok(insertStep(triage, { from: 'classify', port: 'next' }, { type: 'delay' }));
    expect(node(def, 'classify')?.next).toBe('delay');
    expect(node(def, 'delay')).toEqual({ id: 'delay', type: 'delay', next: 'route' });
  });

  it('REQ-316: insert on the trigger edge moves the entry; on an End pill it ends the path', () => {
    const first = ok(insertStep(triage, { trigger: true }, { type: 'notify' }));
    expect(first.entry).toBe('notify');
    expect(node(first, 'notify')?.next).toBe('classify');
    const last = ok(
      insertStep(triage, { from: 'notify_support', port: 'next' }, { type: 'delay' }),
    );
    expect(node(last, 'notify_support')?.next).toBe('delay');
    expect(node(last, 'delay')?.next).toBeNull();
  });

  it('REQ-316: an inserted condition takes the old target on Yes and starts No at End', () => {
    const def = ok(insertStep(triage, { from: 'route', port: 'on_false' }, { type: 'condition' }));
    expect(node(def, 'route')?.on_false).toBe('condition');
    expect(node(def, 'condition')).toMatchObject({ on_true: 'notify_support', on_false: null });
    expect(node(def, 'condition')).not.toHaveProperty('next');
  });

  it('REQ-316: a new id is the type plus the first free number, as a template can read it', () => {
    expect(freeId(triage, 'notify')).toBe('notify');
    const def = definitionOf([
      ['notify', 'notify', 'notify_2'],
      ['notify_2', 'notify', null],
    ]);
    expect(freeId(def, 'notify')).toBe('notify_3');
    expect(freeId(triage, 'Send Email!')).toBe('send_email');
    expect(freeId(triage, '***')).toBe('step');
    expect(freeId(triage, 'route', new Set(['route_2']))).toBe('route_3');
  });

  it('REQ-316: insert refuses an unknown step, a way out the type lacks and an empty type', () => {
    expect(insertStep(triage, { from: 'nope', port: 'next' }, { type: 'delay' })).toMatchObject({
      ok: false,
      reason: 'unknown_node',
    });
    expect(insertStep(triage, { from: 'route', port: 'next' }, { type: 'delay' })).toMatchObject({
      ok: false,
      reason: 'unknown_port',
    });
    expect(insertStep(triage, { from: 'classify', port: 'on_true' }, { type: 'x' })).toMatchObject({
      ok: false,
      reason: 'unknown_port',
    });
    expect(insertStep(triage, { trigger: true }, { type: ' ' })).toMatchObject({
      ok: false,
      reason: 'invalid_type',
    });
  });

  it('REQ-316: deleting a step moves the edges into it to where it went', () => {
    const def = ok(deleteSteps(triage, ['refund_gate']));
    expect(node(def, 'route')?.on_true).toBe('issue_refund');
    expect(node(def, 'refund_gate')).toBeUndefined();
  });

  it('REQ-316: deleting the entry moves the trigger on', () => {
    const def = ok(deleteSteps(triage, ['classify']));
    expect(def.entry).toBe('route');
  });

  it('REQ-316: a condition needs a branch choice, and keeping one drops what only the other reached', () => {
    expect(deleteSteps(triage, ['route'])).toMatchObject({
      ok: false,
      reason: 'branch_choice_needed',
    });
    const yes = ok(deleteSteps(triage, ['route'], { route: 'keep_yes' }));
    expect(shape(yes)).toEqual([
      ['classify', 'refund_gate', null, null],
      ['refund_gate', 'issue_refund', null, null],
      ['issue_refund', 'notify_customer', null, null],
      ['notify_customer', null, null, null],
    ]);
    const no = ok(deleteSteps(triage, ['route'], { route: 'keep_no' }));
    expect(shape(no)).toEqual([
      ['classify', 'notify_support', null, null],
      ['notify_support', null, null, null],
    ]);
    const neither = ok(deleteSteps(triage, ['route'], { route: 'end' }));
    expect(shape(neither)).toEqual([['classify', null, null, null]]);
  });

  it('REQ-316: a step the kept branch also reaches stays, and one nothing reached stays too', () => {
    const def = definitionOf([
      ['c', 'condition', 'y', 'n'],
      ['y', 'notify', 'join'],
      ['n', 'notify', 'join'],
      ['join', 'notify', null],
      ['scratch', 'notify', 'n'],
    ]);
    const kept = ok(deleteSteps(def, ['c'], { c: 'keep_yes' }));
    expect(kept.entry).toBe('y');
    expect(kept.nodes.map((n) => n.id)).toEqual(['y', 'join', 'scratch']);
    // The scratch step pointed into the dropped branch; that link now ends.
    expect(node(kept, 'scratch')?.next).toBeNull();
  });

  it('REQ-316: a loop back to the condition from its dropped branch goes with the branch', () => {
    const def = ok(deleteSteps(runaway, ['is_shipped'], { is_shipped: 'keep_yes' }));
    expect(shape(def)).toEqual([
      ['check_order', 'done', null, null],
      ['done', null, null, null],
    ]);
  });

  it('REQ-316: a multi-selection deletes as one, passing straight through a chain', () => {
    const def = ok(deleteSteps(triage, ['refund_gate', 'issue_refund']));
    expect(node(def, 'route')?.on_true).toBe('notify_customer');
    const loop = ok(deleteSteps(runaway, ['hold', 'check_order']));
    // The trigger passed into the deleted chain; the condition's No looped through it.
    expect(loop.entry).toBe('is_shipped');
    expect(node(loop, 'is_shipped')).toMatchObject({ on_true: 'done', on_false: 'is_shipped' });
  });

  it('REQ-316: a deleted loop with no way out ends, and no step left means no entry', () => {
    const def = definitionOf([
      ['a', 'notify', 'b'],
      ['b', 'notify', 'a'],
    ]);
    const gone = ok(deleteSteps(def, ['a', 'b']));
    expect(gone.entry).toBe('');
    expect(gone.nodes).toEqual([]);
    const graph = buildGraph(gone);
    const end = graph.nodes.find((n) => n.data.kind === 'end');
    expect(graph.nodes.map((n) => n.data.kind)).toEqual(['trigger', 'end']);
    expect(graph.edges.map((e) => [e.source, e.target])).toEqual([[TRIGGER_ID, end?.id]]);
    expect(graph.nodes[0]?.data.goesTo).toBe('end');
  });

  it('REQ-316: delete refuses an empty selection and an unknown step', () => {
    expect(deleteSteps(triage, [])).toMatchObject({ ok: false, reason: 'nothing_selected' });
    expect(deleteSteps(triage, ['nope'])).toMatchObject({ ok: false, reason: 'unknown_node' });
  });

  it('REQ-316: Connect to… points any way out at a step, itself, or End', () => {
    const loop = ok(connect(triage, { from: 'notify_support', port: 'next' }, 'notify_support'));
    expect(node(loop, 'notify_support')?.next).toBe('notify_support');
    const yes = ok(connect(triage, { from: 'route', port: 'on_true' }, 'notify_customer'));
    expect(node(yes, 'route')?.on_true).toBe('notify_customer');
    const end = ok(connect(triage, { from: 'classify', port: 'next' }, null));
    expect(node(end, 'classify')?.next).toBeNull();
    expect(connect(triage, { from: 'route', port: 'next' }, 'classify')).toMatchObject({
      ok: false,
      reason: 'unknown_port',
    });
    expect(connect(triage, { from: 'classify', port: 'next' }, 'nope')).toMatchObject({
      ok: false,
      reason: 'unknown_node',
    });
  });

  it('REQ-316: set entry points the trigger at a step, and only at one that exists', () => {
    expect(ok(setEntry(triage, 'route')).entry).toBe('route');
    expect(setEntry(triage, 'nope')).toMatchObject({ ok: false, reason: 'unknown_node' });
  });

  it('REQ-316: a node may be called trigger without clashing with the trigger edge', () => {
    const def = definitionOf([['trigger', 'notify', null]]);
    const after = ok(insertStep(def, { from: 'trigger', port: 'next' }, { type: 'delay' }));
    expect(after.entry).toBe('trigger');
    expect(node(after, 'trigger')?.next).toBe('delay');
  });

  it('REQ-316: a condition named like an Object method still needs its branch choice', () => {
    const def = definitionOf([
      ['constructor', 'condition', 'y', 'n'],
      ['y', 'notify', null],
      ['n', 'notify', null],
    ]);
    expect(deleteSteps(def, ['constructor'])).toMatchObject({
      ok: false,
      reason: 'branch_choice_needed',
    });
  });

  it('REQ-316: a command refuses an id two steps share, rather than guess which one', () => {
    const def = definitionOf([
      ['a', 'notify', 'x'],
      ['a', 'notify', 'y'],
      ['x', 'notify', null],
      ['y', 'notify', null],
    ]);
    const refused = { ok: false, reason: 'duplicate_id' };
    expect(insertStep(def, { from: 'a', port: 'next' }, { type: 'delay' })).toMatchObject(refused);
    expect(connect(def, { from: 'x', port: 'next' }, 'a')).toMatchObject(refused);
    expect(connect(def, { from: 'a', port: 'next' }, null)).toMatchObject(refused);
    expect(deleteSteps(def, ['a'])).toMatchObject(refused);
    expect(setEntry(def, 'a')).toMatchObject(refused);
    // Steps with ids of their own still edit.
    expect(ok(connect(def, { from: 'x', port: 'next' }, 'y')).nodes[2]?.next).toBe('y');
  });
});

describe('builder param edits', () => {
  it('REQ-494: setParams replaces every param of one step and leaves the rest alone', () => {
    const before = structuredClone(triage);
    const after = ok(setParams(triage, 'issue_refund', { integration: 'stripe', version: 1 }));
    expect(triage).toEqual(before);
    expect(node(after, 'issue_refund')?.params).toEqual({ integration: 'stripe', version: 1 });
    expect(node(after, 'route')).toBe(node(triage, 'route'));
    expect(setParams(triage, 'nope', {}).ok).toBe(false);
  });

  it('REQ-318: setParam sets one param on a new definition and leaves the rest alone', () => {
    const before = structuredClone(triage);
    const after = ok(setParam(triage, 'issue_refund', 'amount_usd', 12.5));
    expect(triage).toEqual(before);
    expect(node(after, 'issue_refund')?.params).toEqual({
      action: 'refund',
      order_id: '{{trigger.body.order_id}}',
      amount_usd: 12.5,
    });
    expect(node(after, 'route')).toBe(node(triage, 'route'));
  });

  it('REQ-318: setParam with no value removes the param, and works on a step with no params yet', () => {
    const removed = ok(setParam(triage, 'notify_customer', 'subject', undefined));
    expect(node(removed, 'notify_customer')?.params).not.toHaveProperty('subject');
    const fresh = ok(insertStep(triage, { trigger: true }, { type: 'delay' }));
    expect(node(ok(setParam(fresh, 'delay', 'seconds', 60)), 'delay')?.params).toEqual({
      seconds: 60,
    });
  });

  it('REQ-318: setParam refuses an unknown step and an id two steps share', () => {
    expect(setParam(triage, 'nope', 'x', 1)).toMatchObject({ ok: false, reason: 'unknown_node' });
    const twice = { ...triage, nodes: [...triage.nodes, { id: 'route', type: 'delay' }] };
    expect(setParam(twice, 'route', 'op', 'equals')).toMatchObject({
      ok: false,
      reason: 'duplicate_id',
    });
  });
});
