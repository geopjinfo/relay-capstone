import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { regrouped, withDefinition, type Draft } from '../../../src/builder/draft.js';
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

describe('grouping against the latest draft (REQ-518, #1306)', () => {
  it('REQ-518: grouping keeps memberships and groups the caller had not seen yet', () => {
    // The draft already has g2 with notify_support, from an edit the click's render didn't see.
    const draft: Draft = {
      definition: triage,
      pinned: {},
      notes: [],
      names: {},
      branchNames: {},
      groups: [
        { id: 'g1', label: 'Intake' },
        { id: 'g2', label: 'Replies' },
      ],
      groupOf: { classify: 'g1', notify_support: 'g2' },
    };
    const next = regrouped(draft, { route: 'g3' }, { id: 'g3', label: 'Group 3' });
    expect(next.groupOf).toEqual({ classify: 'g1', notify_support: 'g2', route: 'g3' });
    expect(next.groups.map((g) => g.id)).toEqual(['g1', 'g2', 'g3']);
  });

  it('REQ-518: taking the last step out of a group drops it from the latest draft', () => {
    const draft: Draft = {
      definition: triage,
      pinned: {},
      notes: [],
      names: {},
      branchNames: {},
      groups: [
        { id: 'g1', label: 'Intake' },
        { id: 'g2', label: 'Replies' },
      ],
      groupOf: { classify: 'g1', notify_support: 'g2' },
    };
    const next = regrouped(draft, { classify: '' });
    expect(next.groupOf).toEqual({ classify: '', notify_support: 'g2' });
    expect(next.groups).toEqual([{ id: 'g2', label: 'Replies' }]);
  });
});

describe('a typing run is judged against where it started (REQ-518, #1306)', () => {
  const JSON_RUN = 'json\u00000';
  const renamed = (def: WorkflowDefinition, from: string, to: string): WorkflowDefinition => ({
    ...def,
    nodes: def.nodes.map((n) => (n.id === from ? { ...n, id: to } : n)),
  });

  it('REQ-518: an id renamed and renamed back in one typing run keeps its name and records nothing', () => {
    const history = startHistory<Draft>({
      definition: triage,
      pinned: { route: { x: 10, y: 20 } },
      notes: [],
      ...LAYOUT,
      names: { route: 'Triage' },
      groupOf: { route: 'g1' },
    });
    const away = withDefinition(history, renamed(triage, 'route', 'r2'), JSON_RUN);
    const back = withDefinition(away, triage, JSON_RUN);
    expect(back.present).toBe(history.present);
    expect(back.past).toHaveLength(0);
  });

  it('REQ-518: a freed id added and taken out again in one typing run leaves its old name for undo', () => {
    const history = startHistory<Draft>({
      definition: without(triage, 'route'),
      pinned: {},
      notes: [],
      ...LAYOUT,
      names: { route: 'Old' },
    });
    const added = withDefinition(history, triage, JSON_RUN);
    expect(added.present.names).toEqual({});
    const gone = withDefinition(added, without(triage, 'route'), JSON_RUN);
    expect(gone.present).toBe(history.present);
    expect(gone.past).toHaveLength(0);
  });

  it('REQ-518: an id new to the run still starts unnamed however the run got there', () => {
    const history = startHistory<Draft>({
      definition: without(triage, 'route'),
      pinned: {},
      notes: [],
      ...LAYOUT,
      names: { route: 'Old', classify: 'Sort' },
    });
    const away = withDefinition(history, without(without(triage, 'route'), 'classify'), JSON_RUN);
    const both = withDefinition(away, triage, JSON_RUN);
    expect(both.present.names).toEqual({ classify: 'Sort' });
    expect(undo(both).present.names).toEqual({ route: 'Old', classify: 'Sort' });
  });
});
