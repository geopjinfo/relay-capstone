import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { withDefinition, type Draft } from '../../../src/builder/draft.js';
import { startHistory, undo } from '../../../src/builder/history.js';
import { workflowFor } from '../../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;
const without = (def: WorkflowDefinition, id: string): WorkflowDefinition => ({
  ...def,
  nodes: def.nodes.filter((n) => n.id !== id),
});
const LAYOUT = { names: {}, branchNames: {}, groups: [], groupOf: {} } as const;
const start = (pinned: Draft['pinned']) =>
  startHistory<Draft>({ definition: without(triage, 'classify'), pinned, notes: [], ...LAYOUT });

describe('the draft undo steps through (REQ-518 part one)', () => {
  it('REQ-518: a step back under a freed id starts on the layout, and undo gives the old place back', () => {
    // classify was deleted earlier; its card's hand placement stays for an undo of that delete.
    const history = start({ classify: { x: 500, y: 40 }, route: { x: 10, y: 20 } });
    const next = withDefinition(history, triage);
    expect(next.present.pinned).toEqual({ route: { x: 10, y: 20 } });
    expect(undo(next).present.pinned).toEqual({
      classify: { x: 500, y: 40 },
      route: { x: 10, y: 20 },
    });
  });

  it('REQ-518: the same definition records nothing, and an edit keeps the notes and other places', () => {
    const notes = [{ id: 'n1', x: 0, y: 0, w: 100, h: 40, text: 'Owned by support' }];
    const history = startHistory<Draft>({
      definition: triage,
      pinned: { route: { x: 10, y: 20 } },
      notes,
      ...LAYOUT,
    });
    expect(withDefinition(history, triage)).toBe(history);
    const edited = withDefinition(history, without(triage, 'notify_support'));
    expect(edited.past).toHaveLength(1);
    expect(edited.present.pinned).toBe(history.present.pinned);
    expect(edited.present.notes).toBe(notes);
  });

  it('REQ-518: a step back under a freed id starts unnamed and ungrouped, and undo gives its name and group back', () => {
    const history = startHistory<Draft>({
      definition: without(triage, 'route'),
      pinned: {},
      notes: [],
      names: { route: 'Triage', classify: 'Sort' },
      branchNames: { route: { on_true: 'Refund' } },
      groups: [{ id: 'g1', label: 'Intake' }],
      groupOf: { route: 'g1', classify: 'g1' },
    });
    const next = withDefinition(history, triage);
    expect(next.present.names).toEqual({ classify: 'Sort' });
    expect(next.present.branchNames).toEqual({});
    expect(next.present.groupOf).toEqual({ classify: 'g1' });
    const back = undo(next).present;
    expect(back.names).toEqual({ route: 'Triage', classify: 'Sort' });
    expect(back.branchNames).toEqual({ route: { on_true: 'Refund' } });
    expect(back.groupOf).toEqual({ route: 'g1', classify: 'g1' });
  });
});
