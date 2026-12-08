import { describe, expect, it } from 'vitest';
import type { StepNode } from '../../../src/builder/graph-model.js';
import {
  GROUPS_MAX,
  groupFrames,
  membersOf,
  mergeGroups,
  nextGroupLabel,
  withMembers,
} from '../../../src/builder/groups.js';

const card = (id: string, x: number, y: number): StepNode => ({
  id,
  type: 'step',
  position: { x, y },
  width: 224,
  height: 88,
  data: { kind: 'step', label: id, type: 'delay', goesTo: 'end', current: false },
});

describe('groups (REQ-326 part four)', () => {
  it('REQ-326: a frame wraps its drawn cards with room for the name, behind them', () => {
    const [frame] = groupFrames(
      [card('a', 0, 0), card('b', 300, 200), card('c', 900, 900)],
      [{ id: 'g', label: 'Intake' }],
      { a: 'g', b: 'g', hidden: 'g' },
    );
    expect(frame?.position).toEqual({ x: -16, y: -44 });
    expect(frame?.width).toBe(300 + 224 + 32);
    expect(frame?.height).toBe(200 + 88 + 16 + 44);
    expect(frame?.zIndex).toBe(-1);
    expect(frame?.focusable).toBe(false);
    // A step a fold hides still counts; it just isn't framed.
    expect(frame?.ariaLabel).toBe('Group: Intake, 3 steps');
    expect(groupFrames([card('c', 0, 0)], [{ id: 'g', label: 'x' }], { a: 'g' })).toEqual([]);
  });

  it('REQ-326: members are listed by group', () => {
    expect([...membersOf({ a: 'g', b: 'h', c: 'g' })]).toEqual([
      ['g', ['a', 'c']],
      ['h', ['b']],
    ]);
  });

  it('REQ-326: merging keeps groups another tab added and drops ones ungrouped here', () => {
    const merged = mergeGroups(
      [
        { id: 'g', label: 'theirs' },
        { id: 'gone', label: 'x' },
        { id: 'new', label: 'y' },
      ],
      [{ id: 'g', label: 'ours' }],
      new Set(['g', 'gone']),
    );
    expect(merged).toEqual([
      { id: 'g', label: 'ours' },
      { id: 'new', label: 'y' },
    ]);
    const many = Array.from({ length: GROUPS_MAX }, (_, i) => ({
      id: `s${String(i)}`,
      label: 'x',
    }));
    expect(mergeGroups(many, [{ id: 'm', label: 'm' }], new Set(['m']))).toHaveLength(GROUPS_MAX);
  });

  it('REQ-326: a new group gets the first free "Group N" name', () => {
    expect(nextGroupLabel([])).toBe('Group 1');
    expect(nextGroupLabel([{ id: 'a', label: 'Group 2' }])).toBe('Group 3');
  });
});

describe('group membership (REQ-326 part four)', () => {
  it('REQ-326: only live grouped steps count; a group keeps a deleted step for undo', () => {
    const live = new Set(['a']);
    expect([...membersOf({ a: 'g', gone: 'h', out: '' }, live)]).toEqual([['g', ['a']]]);
    expect(
      withMembers(
        [
          { id: 'g', label: 'kept' },
          { id: 'h', label: 'deleted step only' },
          { id: 'e', label: 'empty' },
        ],
        { a: 'g', gone: 'h', out: '' },
      ).map((g) => g.label),
    ).toEqual(['kept', 'deleted step only']);
  });
});
