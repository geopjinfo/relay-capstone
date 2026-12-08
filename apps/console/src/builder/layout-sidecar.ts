import type { WorkflowDefinition, WorkflowUi, WorkflowUiNode } from '@relay/contract';
import type { CardPosition } from './card-position.js';
import type { BranchNames } from './condition-model.js';
import { buildGraph, TRIGGER_ID, type Graph } from './graph-model.js';
import { layoutGraph } from './layout.js';
import { mergeGroups, type Group } from './groups.js';
import { mergeNotes, NOTE_SIZE, type Note } from './notes.js';
import { stepPrint } from './drafted-steps.js';

/** The layout's step names keep within the sidecar's 120 characters. */
const LABEL_MAX = 120;

/** What the builder keeps of a stored layout (REQ-326 part three, D-1636). */
export interface LayoutSeed {
  readonly names: Readonly<Record<string, string>>;
  readonly branchNames: Readonly<Record<string, BranchNames>>;
  readonly pinned: Readonly<Record<string, CardPosition>>;
  /** The canvas notes (part four). */
  readonly notes: readonly Note[];
  /** Every note id this page has had, so a note deleted here isn't taken back from the store. */
  readonly knownNotes: ReadonlySet<string>;
  /** Groups (part four), the group of each grouped step, and every group id this page has had. */
  readonly groups: readonly Group[];
  readonly groupOf: Readonly<Record<string, string>>;
  readonly knownGroups: ReadonlySet<string>;
  /** Fingerprints of the steps marked "AI drafted" (REQ-328 part three), by step id. */
  readonly drafted: Readonly<Record<string, string>>;
}

export const EMPTY_UI: WorkflowUi = { schema: 1, nodes: {}, notes: [], groups: [] };

// Half a pixel: a stored place that matches the layout's own was never moved by hand.
const moved = (a: CardPosition, b: CardPosition | undefined): boolean =>
  b === undefined || Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5;

const positionsOf = (laid: Graph): Map<string, CardPosition> =>
  new Map(laid.nodes.map((n) => [n.id, n.position]));

/** Every card's place is stored, so only one off the layout's own place counts as placed by hand. */
export function seedFromUi(ui: WorkflowUi, laid: Graph): LayoutSeed {
  const at = positionsOf(laid);
  const names: Record<string, string> = {};
  const branchNames: Record<string, BranchNames> = {};
  const pinned: Record<string, CardPosition> = {};
  const groupOf: Record<string, string> = {};
  const drafted: Record<string, string> = {};
  const groupIds = new Set(ui.groups.map((g) => g.id));
  for (const [id, node] of Object.entries(ui.nodes)) {
    if (node.label !== undefined && node.label.trim() !== '') names[id] = node.label;
    const labels = node.branch_labels;
    if (labels !== undefined) {
      branchNames[id] = {
        ...(labels.on_true === undefined ? {} : { on_true: labels.on_true }),
        ...(labels.on_false === undefined ? {} : { on_false: labels.on_false }),
      };
    }
    if (at.has(id) && moved(node, at.get(id))) pinned[id] = { x: node.x, y: node.y };
    if (node.group_id !== undefined && groupIds.has(node.group_id)) groupOf[id] = node.group_id;
    if (node.drafted !== undefined) drafted[id] = node.drafted;
  }
  const trigger = ui.trigger;
  if (trigger !== undefined && moved(trigger, at.get(TRIGGER_ID))) {
    pinned[TRIGGER_ID] = { x: trigger.x, y: trigger.y };
  }
  return {
    names,
    branchNames,
    pinned,
    notes: ui.notes,
    knownNotes: new Set(ui.notes.map((n) => n.id)),
    groups: ui.groups,
    groupOf,
    knownGroups: groupIds,
    drafted,
  };
}

/**
 * Every step's place, name and branch names and the notes, over the stored layout so other
 * fields are kept and notes another tab added survive.
 */
export function uiFor(
  base: WorkflowUi,
  definition: WorkflowDefinition,
  seed: LayoutSeed,
  laid: Graph,
): WorkflowUi {
  const at = positionsOf(laid);
  const placeOf = (id: string): CardPosition =>
    (Object.hasOwn(seed.pinned, id) ? seed.pinned[id] : undefined) ?? at.get(id) ?? { x: 0, y: 0 };
  const groups = mergeGroups(base.groups, seed.groups, seed.knownGroups);
  const groupIds = new Set(groups.map((g) => g.id));
  const nodes: Record<string, WorkflowUiNode> = {};
  for (const step of definition.nodes) {
    const id = step.id;
    // A second card for a used id has a card id of its own; the first one owns the entry.
    if (Object.hasOwn(nodes, id)) continue;
    const stored = Object.hasOwn(base.nodes, id) ? base.nodes[id] : undefined;
    // Name, branch names and group come from the editor; a cleared one must not survive.
    const kept = Object.fromEntries(
      Object.entries(stored ?? {}).filter(
        ([k]) => k !== 'label' && k !== 'branch_labels' && k !== 'group_id' && k !== 'drafted',
      ),
    );
    // A step this page never grouped keeps a group another tab made, so that group isn't emptied.
    const theirs =
      stored?.group_id !== undefined && !seed.knownGroups.has(stored.group_id)
        ? stored.group_id
        : undefined;
    const group = Object.hasOwn(seed.groupOf, id) ? seed.groupOf[id] : theirs;
    const { x, y } = placeOf(id);
    const name = Object.hasOwn(seed.names, id) ? seed.names[id]?.trim() : undefined;
    const branches = Object.hasOwn(seed.branchNames, id) ? seed.branchNames[id] : undefined;
    // A mark another tab stored is kept too; either way only while the step is unchanged, so
    // whichever of the two still matches wins (this tab's can be older than the store's).
    const now = stepPrint(step);
    const mine = Object.hasOwn(seed.drafted, id) ? seed.drafted[id] : undefined;
    const print = [mine, stored?.drafted].find((p) => p === now);
    nodes[id] = {
      ...kept,
      x,
      y,
      ...(name === undefined || name === '' ? {} : { label: name.slice(0, LABEL_MAX) }),
      ...(branches === undefined ? {} : { branch_labels: { ...branches } }),
      ...(group === undefined || !groupIds.has(group) ? {} : { group_id: group }),
      ...(print === undefined ? {} : { drafted: print }),
    };
  }
  const trigger = placeOf(TRIGGER_ID);
  return {
    ...base,
    nodes,
    trigger: { ...base.trigger, x: trigger.x, y: trigger.y },
    notes: mergeNotes(base.notes, seed.notes, seed.knownNotes),
    groups,
  };
}

/** Where a new note goes: above the top left card, stepped so notes added in a row don't stack. */
export function newNotePlace(
  definition: WorkflowDefinition,
  pinned: Readonly<Record<string, CardPosition>>,
  count: number,
): CardPosition {
  const cards = layoutGraph(buildGraph(definition)).nodes.map(
    (n) => (Object.hasOwn(pinned, n.id) ? pinned[n.id] : undefined) ?? n.position,
  );
  const left = Math.min(0, ...cards.map((c) => c.x));
  const top = Math.min(0, ...cards.map((c) => c.y));
  const step = (count % 5) * 24;
  // Every fifth note starts a new column, so the sixth doesn't land on the first.
  const column = Math.floor(count / 5) * (NOTE_SIZE.w + 24);
  return { x: left + column + step, y: top - NOTE_SIZE.h - 48 + step };
}
