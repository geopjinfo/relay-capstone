import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import {
  addToGroup,
  groupCost,
  conditionGroupOf,
  groupShrunk,
  removeFromGroup,
  switchJoin,
} from '../../../src/builder/condition-group.js';
import { connect } from '../../../src/builder/edits.js';
import { workflowFor } from '../../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;
type Node = WorkflowDefinition['nodes'][number];
const cond = (id: string, on_true: string | null, on_false: string | null): Node => ({
  id,
  type: 'condition',
  params: { left: 'a', op: 'equals', right: 'a' },
  on_true,
  on_false,
});
const flow = (nodes: Node[], entry = nodes[0]?.id ?? ''): WorkflowDefinition => ({
  ...triage,
  entry,
  nodes: [
    ...nodes,
    { id: 'yes', type: 'delay', next: null },
    { id: 'no', type: 'delay', next: null },
  ],
});
const node = (d: WorkflowDefinition, id: string) => d.nodes.find((n) => n.id === id);

describe('Condition groups (REQ-320)', () => {
  it('REQ-320: a lone condition is a group of one with no join', () => {
    expect(conditionGroupOf(triage, 'route')).toEqual({ join: null, ids: ['route'] });
  });

  it('REQ-320: a chain on Yes with one shared No reads as an AND group from any of its steps', () => {
    const d = flow([cond('a', 'b', 'no'), cond('b', 'c', 'no'), cond('c', 'yes', 'no')]);
    for (const id of ['a', 'b', 'c'])
      expect(conditionGroupOf(d, id)).toEqual({ join: 'and', ids: ['a', 'b', 'c'] });
  });

  it('REQ-320: a chain on No with one shared Yes reads as an OR group', () => {
    const d = flow([cond('a', 'yes', 'b'), cond('b', 'yes', 'no')]);
    expect(conditionGroupOf(d, 'b')).toEqual({ join: 'or', ids: ['a', 'b'] });
  });

  it('REQ-320: a condition another step also reaches is not folded into a group', () => {
    // `b` is the entry as well, so a run can reach it without passing `a`.
    const d = flow([cond('a', 'b', 'no'), cond('b', 'yes', 'no')], 'b');
    expect(conditionGroupOf(d, 'a')).toEqual({ join: null, ids: ['a'] });
  });

  it('REQ-320: branches that part ways, or a loop of conditions, are not a group', () => {
    expect(
      conditionGroupOf(flow([cond('a', 'b', 'yes'), cond('b', 'yes', 'no')]), 'a').join,
    ).toBeNull();
    const loop = flow([cond('a', 'b', 'no'), cond('b', 'a', 'no')], 'yes');
    expect(conditionGroupOf(loop, 'a').ids.length).toBeLessThanOrEqual(2);
  });

  it('REQ-320: a stale on_true on a step that has only next does not hide the head of a group', () => {
    // Any node may carry on_true, but only a condition runs it; listed first, it used to be
    // taken as the one way into `b`, so `b` read as a lone condition.
    const stale: Node = { id: 'note', type: 'delay', next: 'a', on_true: 'b' };
    const d = flow([stale, cond('a', 'b', 'no'), cond('b', 'yes', 'no')], 'note');
    expect(conditionGroupOf(d, 'b')).toEqual({ join: 'and', ids: ['a', 'b'] });
    expect(addToGroup(d, 'b', 'or')).toMatchObject({ ok: false, reason: 'invalid_type' });
  });

  it('REQ-320: adding from any step of a group goes after its tail, and every step keeps the shared branch', () => {
    const d0 = flow([cond('a', 'b', 'no'), cond('b', 'c', 'no'), cond('c', 'yes', 'no')]);
    const added = addToGroup(d0, 'b', 'and');
    if (!added.ok || added.id === undefined) throw new Error('not added');
    const d = added.definition;
    expect(node(d, 'c')?.on_true).toBe(added.id);
    expect(node(d, added.id)).toMatchObject({ on_true: 'yes', on_false: 'no' });
    for (const id of ['a', 'b', 'c', added.id]) expect(node(d, id)?.on_false).toBe('no');
    expect(conditionGroupOf(d, 'a')).toEqual({ join: 'and', ids: ['a', 'b', 'c', added.id] });
  });

  it('REQ-320: editing one branch of a step breaks the group into single conditions, without a word', () => {
    const d0 = flow([cond('a', 'b', 'no'), cond('b', 'c', 'no'), cond('c', 'yes', 'no')]);
    const edited = connect(d0, { from: 'b', port: 'on_false' }, 'yes');
    if (!edited.ok) throw new Error(edited.message);
    // `b` no longer shares the No, so neither of its links holds and nothing else reads as one.
    for (const id of ['a', 'b', 'c'])
      expect(conditionGroupOf(edited.definition, id)).toEqual({ join: null, ids: [id] });
  });

  it('REQ-320: adding an AND condition chains a new step on Yes that shares the No branch', () => {
    const added = addToGroup(triage, 'route', 'and');
    if (!added.ok || added.id === undefined) throw new Error('not added');
    const d = added.definition;
    expect(node(d, 'route')?.on_true).toBe(added.id);
    expect(node(d, added.id)).toMatchObject({
      type: 'condition',
      on_true: 'refund_gate',
      on_false: 'notify_support',
    });
    expect(conditionGroupOf(d, 'route')).toEqual({ join: 'and', ids: ['route', added.id] });
  });

  it('REQ-320: adding an OR condition goes after the last step of the group, on No', () => {
    const d0 = flow([cond('a', 'yes', 'b'), cond('b', 'yes', 'no')]);
    const added = addToGroup(d0, 'a', 'or');
    if (!added.ok || added.id === undefined) throw new Error('not added');
    expect(node(added.definition, 'b')?.on_false).toBe(added.id);
    expect(conditionGroupOf(added.definition, 'a')).toEqual({
      join: 'or',
      ids: ['a', 'b', added.id],
    });
  });

  it('REQ-320: a group refuses the other join, and an unknown step is refused', () => {
    const d = flow([cond('a', 'b', 'no'), cond('b', 'yes', 'no')]);
    expect(addToGroup(d, 'a', 'or')).toMatchObject({ ok: false, reason: 'invalid_type' });
    expect(addToGroup(d, 'nope', 'and')).toMatchObject({ ok: false, reason: 'unknown_node' });
  });

  it('REQ-320: the step cost counts each condition as one step against max_steps', () => {
    const group = { join: 'and' as const, ids: ['a', 'b', 'c'] };
    expect(groupCost(group, 50)).toBe(
      'A run spends 1 to 3 steps here, of the 50 it may take (max_steps).',
    );
    expect(groupCost(group, 2)).toBe(
      'A run spends 1 to 3 steps here, of the 2 it may take (max_steps). A run can stop at the cap here.',
    );
  });

  const ports = (d: WorkflowDefinition, ids: readonly string[]) =>
    ids.map((id) => {
      const n = node(d, id);
      return [id, n?.on_true ?? null, n?.on_false ?? null];
    });
  const edited = (r: ReturnType<typeof switchJoin>): WorkflowDefinition => {
    if (!r.ok) throw new Error(r.message);
    return r.definition;
  };

  it('REQ-320: switching a 2-step AND group to OR chains on No and keeps its pass and fail exits', () => {
    const d = edited(switchJoin(flow([cond('a', 'b', 'no'), cond('b', 'yes', 'no')]), 'b'));
    expect(ports(d, ['a', 'b'])).toEqual([
      ['a', 'yes', 'b'],
      ['b', 'yes', 'no'],
    ]);
    expect(conditionGroupOf(d, 'a')).toEqual({ join: 'or', ids: ['a', 'b'] });
  });

  it('REQ-320: switching a 3-step AND group to OR keeps its members in order', () => {
    const d0 = flow([cond('a', 'b', 'no'), cond('b', 'c', 'no'), cond('c', 'yes', 'no')]);
    const d = edited(switchJoin(d0, 'a'));
    expect(ports(d, ['a', 'b', 'c'])).toEqual([
      ['a', 'yes', 'b'],
      ['b', 'yes', 'c'],
      ['c', 'yes', 'no'],
    ]);
    expect(conditionGroupOf(d, 'c')).toEqual({ join: 'or', ids: ['a', 'b', 'c'] });
    // And back again is the group it started as.
    expect(edited(switchJoin(d, 'b'))).toEqual(d0);
  });

  it('REQ-320: switching a 2-step OR group to AND chains on Yes and keeps its pass and fail exits', () => {
    const d = edited(switchJoin(flow([cond('a', 'yes', 'b'), cond('b', 'yes', 'no')]), 'a'));
    expect(ports(d, ['a', 'b'])).toEqual([
      ['a', 'b', 'no'],
      ['b', 'yes', 'no'],
    ]);
    expect(conditionGroupOf(d, 'a')).toEqual({ join: 'and', ids: ['a', 'b'] });
  });

  it('REQ-320: switching a 3-step OR group to AND keeps its members in order', () => {
    const d0 = flow([cond('a', 'yes', 'b'), cond('b', 'yes', 'c'), cond('c', 'yes', 'no')]);
    const d = edited(switchJoin(d0, 'c'));
    expect(conditionGroupOf(d, 'a')).toEqual({ join: 'and', ids: ['a', 'b', 'c'] });
    expect(ports(d, ['a', 'c'])).toEqual([
      ['a', 'b', 'no'],
      ['c', 'yes', 'no'],
    ]);
    expect(edited(switchJoin(d, 'a'))).toEqual(d0);
  });

  it('REQ-320: switching a lone condition changes nothing, and an unknown step is refused', () => {
    const r = switchJoin(triage, 'route');
    expect(r.ok && r.definition).toBe(triage);
    expect(switchJoin(triage, 'nope')).toMatchObject({ ok: false, reason: 'unknown_node' });
  });

  const and3 = () => flow([cond('a', 'b', 'no'), cond('b', 'c', 'no'), cond('c', 'yes', 'no')]);

  it('REQ-320: removing the head makes the next step the head and leaves it on the exits', () => {
    const d = edited(removeFromGroup(and3(), 'a'));
    expect(d.entry).toBe('b');
    expect(ports(d, ['a'])).toEqual([['a', 'yes', 'no']]);
    expect(conditionGroupOf(d, 'b')).toEqual({ join: 'and', ids: ['b', 'c'] });
    expect(conditionGroupOf(d, 'a')).toEqual({ join: null, ids: ['a'] });
  });

  it('REQ-320: removing a middle step links its predecessor straight to its successor', () => {
    const d = edited(removeFromGroup(and3(), 'b'));
    expect(ports(d, ['a', 'b'])).toEqual([
      ['a', 'c', 'no'],
      ['b', 'yes', 'no'],
    ]);
    expect(conditionGroupOf(d, 'a')).toEqual({ join: 'and', ids: ['a', 'c'] });
    expect(conditionGroupOf(d, 'b')).toEqual({ join: null, ids: ['b'] });
  });

  it('REQ-320: removing the tail of an OR group passes its exit on to the step before', () => {
    const d0 = flow([cond('a', 'yes', 'b'), cond('b', 'yes', 'c'), cond('c', 'yes', 'no')]);
    const d = edited(removeFromGroup(d0, 'c'));
    expect(ports(d, ['b', 'c'])).toEqual([
      ['b', 'yes', 'no'],
      ['c', 'yes', 'no'],
    ]);
    expect(conditionGroupOf(d, 'a')).toEqual({ join: 'or', ids: ['a', 'b'] });
    expect(conditionGroupOf(d, 'c')).toEqual({ join: null, ids: ['c'] });
  });

  it('REQ-320: a smaller group or none is worded, a switch or a bigger group is not', () => {
    const and = (...ids: string[]) => ({ join: 'and' as const, ids });
    expect(groupShrunk(and('a', 'b'), { join: null, ids: ['a'] })).toBe(
      'This condition left its AND group.',
    );
    expect(groupShrunk(and('a', 'b', 'c'), and('a', 'b'))).toBe(
      'The AND group now has 2 conditions.',
    );
    expect(groupShrunk(and('a', 'b'), { join: 'or', ids: ['a', 'b'] })).toBeNull();
    expect(groupShrunk(and('a', 'b'), and('a', 'b', 'c'))).toBeNull();
    expect(groupShrunk({ join: null, ids: ['a'] }, { join: null, ids: ['a'] })).toBeNull();
  });

  it('REQ-320: a step outside a group has nothing to be removed from', () => {
    expect(removeFromGroup(triage, 'route')).toMatchObject({ ok: false, reason: 'invalid_type' });
    expect(removeFromGroup(triage, 'nope')).toMatchObject({ ok: false, reason: 'unknown_node' });
  });
});
