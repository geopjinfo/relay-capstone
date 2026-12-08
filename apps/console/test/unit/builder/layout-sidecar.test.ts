import { describe, expect, it } from 'vitest';
import { WorkflowUi } from '@relay/contract';
import { buildGraph, TRIGGER_ID } from '../../../src/builder/graph-model.js';
import { layoutGraph } from '../../../src/builder/layout.js';
import { EMPTY_UI, seedFromUi, uiFor } from '../../../src/builder/layout-sidecar.js';
import { workflowFor } from '../../support/fixtures.js';
import { layoutTooLarge } from '../../../src/builder/use-layout-save.js';
import { stepPrint } from '../../../src/builder/drafted-steps.js';

const definition = workflowFor('wf_support_triage').definition;
const laid = layoutGraph(buildGraph(definition));
const at = (id: string) => {
  const n = laid.nodes.find((c) => c.id === id);
  if (n === undefined) throw new Error(`no card ${id}`);
  return n.position;
};

describe('the builder layout sidecar (REQ-326 part three)', () => {
  it('REQ-326: a stored place that matches the layout is not a hand placement; a moved one is', () => {
    const ui: WorkflowUi = {
      ...EMPTY_UI,
      nodes: {
        classify: { ...at('classify'), label: 'Sort the ticket' },
        route: { x: at('route').x + 120, y: at('route').y, branch_labels: { on_true: 'Refund' } },
        gone: { x: 5, y: 5, label: 'Deleted step' },
      },
      trigger: { x: at(TRIGGER_ID).x - 40, y: at(TRIGGER_ID).y },
    };
    const seed = seedFromUi(ui, laid);
    expect(seed.names).toEqual({ classify: 'Sort the ticket', gone: 'Deleted step' });
    expect(seed.branchNames).toEqual({ route: { on_true: 'Refund' } });
    expect(seed.pinned).toEqual({
      route: { x: at('route').x + 120, y: at('route').y },
      [TRIGGER_ID]: { x: at(TRIGGER_ID).x - 40, y: at(TRIGGER_ID).y },
    });
  });

  it('REQ-326: the stored layout has every step at its place, its name and branch names, and keeps what the builder does not edit', () => {
    const base: WorkflowUi = {
      ...EMPTY_UI,
      nodes: {
        classify: { x: 1, y: 1, label: 'Old name', description: 'Sorts tickets', group_id: 'g1' },
        removed: { x: 9, y: 9 },
      },
      notes: [{ id: 'n1', x: 0, y: 0, w: 100, h: 40, text: 'Ask finance first' }],
      groups: [{ id: 'g1', label: 'Intake' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const ui = uiFor(
      base,
      definition,
      {
        names: { route: 'Is it a refund?' },
        branchNames: { route: { on_false: 'Something else' } },
        pinned: { issue_refund: { x: 700, y: 50 } },
        notes: base.notes,
        knownNotes: new Set(['n1']),
        groups: base.groups,
        groupOf: { classify: 'g1' },
        knownGroups: new Set(['g1']),
        drafted: {},
      },
      laid,
    );
    expect(Object.keys(ui.nodes).sort()).toEqual(definition.nodes.map((n) => n.id).sort());
    // A name cleared in the editor is gone; the rest of the stored entry stays.
    expect(ui.nodes['classify']).toEqual({
      ...at('classify'),
      description: 'Sorts tickets',
      group_id: 'g1',
    });
    expect(ui.nodes['route']).toEqual({
      ...at('route'),
      label: 'Is it a refund?',
      branch_labels: { on_false: 'Something else' },
    });
    expect(ui.nodes['issue_refund']).toEqual({ x: 700, y: 50 });
    expect(ui.trigger).toEqual(at(TRIGGER_ID));
    expect(ui.notes).toEqual(base.notes);
    expect(ui.groups).toEqual(base.groups);
    expect(ui.viewport).toEqual({ x: 0, y: 0, zoom: 1 });
    // Read back, only the hand placement counts as one.
    expect(seedFromUi(ui, laid).pinned).toEqual({ issue_refund: { x: 700, y: 50 } });
  });

  it('REQ-326: a name longer than the sidecar takes is cut to 120 characters', () => {
    const ui = uiFor(
      EMPTY_UI,
      definition,
      {
        names: { route: 'x'.repeat(300) },
        branchNames: {},
        pinned: {},
        notes: [],
        knownNotes: new Set(),
        groups: [],
        groupOf: {},
        knownGroups: new Set(),
        drafted: {},
      },
      laid,
    );
    expect(ui.nodes['route']?.label).toHaveLength(120);
  });
});

describe('layoutTooLarge (REQ-326 part three)', () => {
  const ui = (nodes: number, text = ''): WorkflowUi => ({
    schema: 1,
    nodes: Object.fromEntries(
      Array.from({ length: nodes }, (_, i) => [`s${String(i)}`, { x: 0, y: 0 }]),
    ),
    notes: text === '' ? [] : [{ id: 'n1', x: 0, y: 0, w: 10, h: 10, text }],
    groups: [],
  });

  it('REQ-326: refuses what the sidecar caps refuse, before sending it', () => {
    expect(layoutTooLarge(ui(1_000))).toBeNull();
    expect(layoutTooLarge(ui(1_001))).toBe('it has more than 1000 steps');
    expect(layoutTooLarge(ui(1, 'x'.repeat(448 * 1_024)))).toBe('it is over 448 KiB');
  });
});

describe('groups through a conflict (REQ-326 part four)', () => {
  it("REQ-326: a step this page never grouped keeps another tab's new group", () => {
    const stored: WorkflowUi = {
      ...EMPTY_UI,
      nodes: {
        route: { x: 0, y: 0, group_id: 'theirs' },
        classify: { x: 0, y: 0, group_id: 'g1' },
      },
      groups: [
        { id: 'g1', label: 'Ungrouped here' },
        { id: 'theirs', label: 'Billing' },
      ],
    };
    const ui = uiFor(
      stored,
      definition,
      {
        names: {},
        branchNames: {},
        pinned: {},
        notes: [],
        knownNotes: new Set(),
        groups: [],
        groupOf: { notify_support: '' },
        knownGroups: new Set(['g1']),
        drafted: {},
      },
      laid,
    );
    expect(ui.groups).toEqual([{ id: 'theirs', label: 'Billing' }]);
    expect(ui.nodes['route']?.group_id).toBe('theirs');
    expect(ui.nodes['classify']?.group_id).toBeUndefined();
    expect(ui.nodes['notify_support']?.group_id).toBeUndefined();
  });
});

describe('"AI drafted" marks in the layout sidecar (REQ-328 part three)', () => {
  const step = (id: string) => {
    const n = definition.nodes.find((x) => x.id === id);
    if (n === undefined) throw new Error(`no step ${id}`);
    return n;
  };
  const seedWith = (drafted: Record<string, string>) => ({
    ...seedFromUi(EMPTY_UI, laid),
    drafted,
  });

  it("REQ-328: a mark is stored as the step's fingerprint and read back into the seed", () => {
    const print = stepPrint(step('classify'));
    const ui = uiFor(EMPTY_UI, definition, seedWith({ classify: print }), laid);
    expect(ui.nodes['classify']?.drafted).toBe(print);
    expect(ui.nodes['route']?.drafted).toBeUndefined();
    expect(WorkflowUi.parse(ui)).toEqual(ui);
    expect(seedFromUi(ui, laid).drafted).toEqual({ classify: print });
  });

  it('REQ-328: a mark whose step changed since it was drafted is dropped on save', () => {
    const edited = {
      ...definition,
      nodes: definition.nodes.map((n) =>
        n.id === 'classify' ? { ...n, params: { ...n.params, prompt: 'changed' } } : n,
      ),
    };
    const ui = uiFor(EMPTY_UI, edited, seedWith({ classify: stepPrint(step('classify')) }), laid);
    expect(ui.nodes['classify']?.drafted).toBeUndefined();
  });

  it('REQ-328: a mark another tab stored is kept while its step is unchanged', () => {
    const print = stepPrint(step('route'));
    const base: WorkflowUi = { ...EMPTY_UI, nodes: { route: { x: 0, y: 0, drafted: print } } };
    const ui = uiFor(base, definition, seedWith({}), laid);
    expect(ui.nodes['route']?.drafted).toBe(print);
  });

  it("REQ-328: after a conflict, the stored mark that matches the step wins over this tab's older one", () => {
    const fresh = stepPrint(step('route'));
    const base: WorkflowUi = { ...EMPTY_UI, nodes: { route: { x: 0, y: 0, drafted: fresh } } };
    const ui = uiFor(base, definition, seedWith({ route: '0123456789abcdef' }), laid);
    expect(ui.nodes['route']?.drafted).toBe(fresh);
  });
});
