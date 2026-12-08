import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { deleteSteps } from '../../../src/builder/edits.js';
import { restoreStep } from '../../../src/builder/restore-step.js';
import { workflowFor } from '../../support/fixtures.js';

const base = workflowFor('wf_support_triage').definition;

function def(nodes: WorkflowDefinition['nodes'], over: Partial<WorkflowDefinition> = {}) {
  return { ...base, entry: nodes[0]?.id ?? '', nodes, ...over };
}

const OLD = def([
  { id: 'a', type: 'notify', params: { message: 'A' }, next: 'b' },
  { id: 'b', type: 'delay', params: { seconds: 5 }, next: 'c' },
  { id: 'c', type: 'notify', params: { message: 'C' }, next: 'd' },
  { id: 'd', type: 'notify', params: { message: 'D' }, next: null },
]);

const deleted = (from: WorkflowDefinition, ids: string[]): WorkflowDefinition => {
  const r = deleteSteps(from, ids);
  if (!r.ok) throw new Error(r.message);
  return r.definition;
};

const restored = (draft: WorkflowDefinition, old: WorkflowDefinition, id: string) => {
  const r = restoreStep(draft, old, id);
  if (!r.ok) throw new Error(r.message);
  return { definition: r.definition, said: r.said };
};

const ways = (d: WorkflowDefinition): Record<string, string | null | undefined> => {
  const out: Record<string, string | null | undefined> = { entry: d.entry };
  for (const n of d.nodes) {
    out[n.id] = n.type === 'condition' ? `${String(n.on_true)}|${String(n.on_false)}` : n.next;
  }
  return out;
};

describe('restoreStep (REQ-325 part two)', () => {
  it('REQ-325: puts a deleted step back where it was, with the settings the version had', () => {
    const draft = deleted(OLD, ['b']);
    const { definition, said } = restored(draft, OLD, 'b');
    expect(ways(definition)).toEqual({ entry: 'a', a: 'b', b: 'c', c: 'd', d: null });
    expect(definition.nodes.find((n) => n.id === 'b')?.params).toEqual({ seconds: 5 });
    expect(said).toBe('Restored b, after a.');
  });

  it('REQ-325: restores a lost chain one step at a time, through the steps still missing', () => {
    const draft = deleted(OLD, ['b', 'c']);
    const first = restored(draft, OLD, 'b').definition;
    expect(ways(first)).toEqual({ entry: 'a', a: 'b', b: 'd', d: null });
    const second = restored(first, OLD, 'c').definition;
    expect(ways(second)).toEqual({ entry: 'a', a: 'b', b: 'c', c: 'd', d: null });
  });

  it('REQ-325: restoring the later step of a lost chain first leaves the earlier way to connect', () => {
    const draft = deleted(OLD, ['b', 'c']);
    const first = restored(draft, OLD, 'c');
    expect(ways(first.definition)).toEqual({ entry: 'a', a: 'd', c: 'd', d: null });
    expect(first.said).toBe('Restored c. Nothing leads to it yet: connect a way to it.');
    const second = restored(first.definition, OLD, 'b').definition;
    expect(ways(second)).toEqual({ entry: 'a', a: 'd', b: 'c', c: 'd', d: null });
  });

  it('REQ-325: follows the branch the delete kept when a lost condition came after the step', () => {
    const old = def([
      { id: 'a', type: 'notify', params: { message: 'A' }, next: 'b' },
      { id: 'b', type: 'delay', params: { seconds: 5 }, next: 'route' },
      { id: 'route', type: 'condition', params: { left: 'x' }, on_true: 'x', on_false: 'y' },
      { id: 'x', type: 'notify', params: { message: 'X' }, next: 'z' },
      { id: 'y', type: 'notify', params: { message: 'Y' }, next: 'z' },
      { id: 'z', type: 'notify', params: { message: 'Z' }, next: null },
    ]);
    const r = deleteSteps(old, ['b', 'route'], { route: 'keep_no' });
    if (!r.ok) throw new Error(r.message);
    const { definition, said } = restored(r.definition, old, 'b');
    expect(ways(definition)).toEqual({ entry: 'a', a: 'b', b: 'y', y: 'z', z: null });
    expect(said).toBe('Restored b, after a.');
  });

  it('REQ-325: ends a way out it can’t place and says so', () => {
    const old = def([
      { id: 'b', type: 'delay', params: { seconds: 5 }, next: 'route' },
      { id: 'route', type: 'condition', params: { left: 'x' }, on_true: 'x', on_false: 'y' },
      { id: 'x', type: 'notify', params: { message: 'X' }, next: null },
      { id: 'y', type: 'notify', params: { message: 'Y' }, next: null },
    ]);
    // The trigger has since moved to a new start step, so nothing says which branch to take.
    const draft = def([
      { id: 'start', type: 'notify', params: { message: 'S' }, next: 'x' },
      { id: 'x', type: 'notify', params: { message: 'X' }, next: null },
      { id: 'y', type: 'notify', params: { message: 'Y' }, next: null },
    ]);
    const { definition, said } = restored(draft, old, 'b');
    expect(definition.nodes.find((n) => n.id === 'b')?.next).toBeNull();
    expect(said).toBe(
      'Restored b. Nothing leads to it yet: connect a way to it. Its Then way ends for now: the step it went through is gone, so connect it.',
    );
  });

  it('REQ-325: takes the trigger back when the version started at the step', () => {
    const draft = deleted(OLD, ['a']);
    const { definition, said } = restored(draft, OLD, 'a');
    expect(definition.entry).toBe('a');
    expect(said).toBe('Restored a, after the trigger.');
  });

  it('REQ-325: leaves a way the author pointed elsewhere since, and says nothing leads in', () => {
    const draft = deleted(OLD, ['b']);
    const moved: WorkflowDefinition = {
      ...draft,
      nodes: [
        ...draft.nodes.map((n) => (n.id === 'a' ? { ...n, next: 'e' } : n)),
        { id: 'e', type: 'notify', params: { message: 'E' }, next: 'c' },
      ],
    };
    const { definition, said } = restored(moved, OLD, 'b');
    expect(ways(definition)).toEqual({ entry: 'a', a: 'e', b: 'c', c: 'd', d: null, e: 'c' });
    expect(said).toBe('Restored b. Nothing leads to it yet: connect a way to it.');
  });

  it('REQ-325: restores a condition with both branches, where they still land', () => {
    const old = def([
      { id: 'a', type: 'notify', params: { message: 'A' }, next: 'route' },
      { id: 'route', type: 'condition', params: { left: 'x' }, on_true: 'yes', on_false: null },
      { id: 'yes', type: 'notify', params: { message: 'Y' }, next: null },
    ]);
    const r = deleteSteps(old, ['route'], { route: 'keep_yes' });
    if (!r.ok) throw new Error(r.message);
    const { definition } = restored(r.definition, old, 'route');
    expect(ways(definition)).toEqual({ entry: 'a', a: 'route', route: 'yes|null', yes: null });
  });

  it('REQ-325: leaves a way the author ended on purpose since', () => {
    const draft = deleted(OLD, ['b']);
    const ended: WorkflowDefinition = {
      ...draft,
      nodes: draft.nodes.map((n) => (n.id === 'a' ? { ...n, next: null } : n)),
    };
    expect(ways(restored(ended, OLD, 'b').definition)).toMatchObject({ a: null, b: 'c' });
  });

  it('REQ-325: branches of a lost condition that meet again don’t count as End', () => {
    const old = def([
      { id: 'a', type: 'notify', params: { message: 'A' }, next: 'b' },
      { id: 'b', type: 'delay', params: { seconds: 5 }, next: 'route' },
      { id: 'route', type: 'condition', params: { left: 'x' }, on_true: 'p', on_false: 'q' },
      { id: 'p', type: 'notify', params: { message: 'P' }, next: 'z' },
      { id: 'q', type: 'notify', params: { message: 'Q' }, next: 'z' },
      { id: 'z', type: 'notify', params: { message: 'Z' }, next: 'w' },
      { id: 'w', type: 'notify', params: { message: 'W' }, next: null },
    ]);
    const draft = def([
      { id: 'a', type: 'notify', params: { message: 'A' }, next: null },
      { id: 'w', type: 'notify', params: { message: 'W' }, next: null },
    ]);
    expect(ways(restored(draft, old, 'b').definition)).toEqual({
      entry: 'a',
      a: null,
      b: 'w',
      w: null,
    });
  });

  it('REQ-325: refuses a step the draft already has, one the version lacks, or one it has twice', () => {
    expect(restoreStep(OLD, OLD, 'b')).toMatchObject({ ok: false, reason: 'duplicate_id' });
    expect(restoreStep(deleted(OLD, ['b']), OLD, 'zzz')).toMatchObject({
      ok: false,
      reason: 'unknown_node',
    });
    const twice = def([...OLD.nodes, { id: 'b', type: 'notify', next: null }]);
    expect(restoreStep(deleted(OLD, ['b']), twice, 'b')).toMatchObject({
      ok: false,
      reason: 'duplicate_id',
    });
  });

  it('REQ-325: copies the settings, so the draft shares nothing with the version it came from', () => {
    const draft = deleted(OLD, ['b']);
    const node = restored(draft, OLD, 'b').definition.nodes.find((n) => n.id === 'b');
    expect(node?.params).toEqual({ seconds: 5 });
    expect(node?.params).not.toBe(OLD.nodes[1]?.params);
  });

  it('REQ-325: keeps a loop back to itself', () => {
    const old = def([
      { id: 'a', type: 'notify', params: { message: 'A' }, next: 'spin' },
      { id: 'spin', type: 'condition', params: { left: 'x' }, on_true: 'spin', on_false: null },
    ]);
    const draft = def([{ id: 'a', type: 'notify', params: { message: 'A' }, next: null }]);
    const { definition } = restored(draft, old, 'spin');
    expect(ways(definition)).toEqual({ entry: 'a', a: 'spin', spin: 'spin|null' });
  });
});
