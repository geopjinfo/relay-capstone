import { describe, expect, it } from 'vitest';
import {
  FRAME_PAD,
  conditionGroupFrames,
  type Box,
} from '../../../src/builder/condition-frames.js';
import { definitionOf } from '../../support/definitions.js';

const box = (x: number, y: number): Box => ({ x, y, width: 224, height: 88 });

describe('condition group frames', () => {
  it('REQ-320: a frame is 12 px outside the union of its members', () => {
    const def = definitionOf([
      ['a', 'condition', 'b', 'z'],
      ['b', 'condition', 'c', 'z'],
      ['c', 'condition', 'z', 'z'],
      ['z', 'notify', null],
    ]);
    const at = new Map([
      ['a', box(0, 0)],
      ['b', box(300, 150)],
      ['c', box(100, 300)],
    ]);
    const [frame, ...rest] = conditionGroupFrames(def, at);
    expect(rest).toEqual([]);
    expect(FRAME_PAD).toBe(12);
    expect(frame).toMatchObject({ join: 'and', count: 3, x: -12, y: -12, width: 548, height: 412 });
  });

  it('REQ-320: two groups get a frame each, an OR group included, and lone conditions none', () => {
    const def = definitionOf([
      ['a', 'condition', 'b', 'x'],
      ['b', 'condition', 'y', 'x'],
      ['c', 'condition', 'y', 'd'],
      ['d', 'condition', 'y', 'x'],
      ['lone', 'condition', 'x', 'y'],
      ['x', 'notify', null],
      ['y', 'notify', null],
    ]);
    const at = new Map(def.nodes.map((n, i) => [n.id, box(i * 10, i * 100)] as const));
    const frames = conditionGroupFrames(def, at);
    expect(frames.map((f) => [f.join, f.ids])).toEqual([
      ['and', ['a', 'b']],
      ['or', ['c', 'd']],
    ]);
  });

  it('REQ-320: fewer than two drawn members is no frame, and the count stays the full group', () => {
    const def = definitionOf([
      ['a', 'condition', 'b', 'z'],
      ['b', 'condition', 'c', 'z'],
      ['c', 'condition', 'z', 'z'],
      ['z', 'notify', null],
    ]);
    expect(conditionGroupFrames(def, new Map([['b', box(10, 20)]]))).toEqual([]);
    expect(conditionGroupFrames(def, new Map())).toEqual([]);
    const two = conditionGroupFrames(
      def,
      new Map([
        ['a', box(0, 0)],
        ['c', box(0, 200)],
      ]),
    );
    expect(two).toHaveLength(1);
    expect(two[0]).toMatchObject({ count: 3, ids: ['a', 'c'] });
  });

  it('REQ-320: the key is the join and the first member, whatever is drawn or where', () => {
    const def = definitionOf([
      ['a', 'condition', 'b', 'z'],
      ['b', 'condition', 'c', 'z'],
      ['c', 'condition', 'z', 'z'],
      ['z', 'notify', null],
    ]);
    const at = (...ids: string[]): Map<string, Box> =>
      new Map(ids.map((id, i) => [id, box(i * 7, i * 90)]));
    expect(conditionGroupFrames(def, at('a', 'b', 'c'))[0]?.key).toBe('and:a');
    expect(conditionGroupFrames(def, at('b', 'c'))[0]?.key).toBe('and:a');
  });
});
