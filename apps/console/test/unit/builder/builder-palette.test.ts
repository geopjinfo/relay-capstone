import { describe, expect, it } from 'vitest';
import { builderCommands, filterBuilderCommands } from '../../../src/builder/builder-palette.js';

const steps = [
  { type: 'delay', name: 'Wait', description: '', category: null },
  { type: 'notify', name: 'notify', description: '', category: null },
];

describe('builder palette commands (REQ-514)', () => {
  it('REQ-514: lists only the actions that can run now, then one add per step', () => {
    const fresh = builderCommands({
      steps,
      where: 'at the start',
      canUndo: false,
      canRedo: false,
      selected: 0,
    });
    expect(fresh.map((c) => c.id)).toEqual(['publish', 'help', 'add:delay', 'add:notify']);
    const busy = builderCommands({
      steps,
      where: 'after classify',
      canUndo: true,
      canRedo: true,
      selected: 2,
    });
    expect(busy.slice(0, 3).map((c) => c.label)).toEqual([
      'Undo',
      'Redo',
      'Delete the selected steps',
    ]);
    expect(busy.find((c) => c.id === 'add:delay')).toEqual({
      id: 'add:delay',
      label: 'Add Wait',
      hint: 'after classify',
    });
  });

  it('REQ-514: no step can be added when the selection has no single place to add after', () => {
    const many = builderCommands({
      steps,
      where: null,
      canUndo: false,
      canRedo: false,
      selected: 2,
    });
    expect(many.some((c) => c.id.startsWith('add:'))).toBe(false);
  });

  it('REQ-514: filtering matches every typed word in any order', () => {
    const all = builderCommands({ steps, where: 'x', canUndo: true, canRedo: false, selected: 1 });
    expect(filterBuilderCommands(all, 'wait add').map((c) => c.id)).toEqual(['add:delay']);
    expect(filterBuilderCommands(all, '  ').length).toBe(all.length);
    expect(filterBuilderCommands(all, 'zzz')).toEqual([]);
  });
});
