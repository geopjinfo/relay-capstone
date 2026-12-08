import type { WorkflowDefinition, WorkflowUi, WorkflowUiNode } from '@relay/contract';
import type { CardPosition } from './canvas.js';
import type { BranchNames } from './condition-model.js';
import { TRIGGER_ID, type Graph } from './graph-model.js';

/** The layout's step names keep within the sidecar's 120 characters. */
const LABEL_MAX = 120;

/** What the builder keeps of a stored layout (REQ-326 part three, D-1636). */
export interface LayoutSeed {
  readonly names: Readonly<Record<string, string>>;
  readonly branchNames: Readonly<Record<string, BranchNames>>;
  readonly pinned: Readonly<Record<string, CardPosition>>;
}

export const EMPTY_UI: WorkflowUi = { schema: 1, nodes: {}, notes: [], groups: [] };

// Half a pixel: a stored place that matches the layout's own was never moved by hand.
const moved = (a: CardPosition, b: CardPosition | undefined): boolean =>
  b === undefined || Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5;

const positionsOf = (laid: Graph): Map<string, CardPosition> =>
  new Map(laid.nodes.map((n) => [n.id, n.position]));

/**
 * Names, branch names and hand placements from a stored layout. Every card's place is stored,
 * so a card counts as placed by hand only where its place differs from where the layout puts it.
 */
export function seedFromUi(ui: WorkflowUi, laid: Graph): LayoutSeed {
  const at = positionsOf(laid);
  const names: Record<string, string> = {};
  const branchNames: Record<string, BranchNames> = {};
  const pinned: Record<string, CardPosition> = {};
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
  }
  const trigger = ui.trigger;
  if (trigger !== undefined && moved(trigger, at.get(TRIGGER_ID))) {
    pinned[TRIGGER_ID] = { x: trigger.x, y: trigger.y };
  }
  return { names, branchNames, pinned };
}

/**
 * The layout to store: every step's place (by hand, else the layout's), name and branch names,
 * over what was loaded, so parts this builder doesn't edit yet (notes, groups, the composer's
 * words) are kept as they were.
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
  const nodes: Record<string, WorkflowUiNode> = {};
  for (const { id } of definition.nodes) {
    // A second card for a used id has a card id of its own; the first one owns the entry.
    if (Object.hasOwn(nodes, id)) continue;
    const stored = Object.hasOwn(base.nodes, id) ? base.nodes[id] : undefined;
    // Name and branch names come from the editor; an emptied one must not survive from `stored`.
    const kept = Object.fromEntries(
      Object.entries(stored ?? {}).filter(([k]) => k !== 'label' && k !== 'branch_labels'),
    );
    const { x, y } = placeOf(id);
    const name = Object.hasOwn(seed.names, id) ? seed.names[id]?.trim() : undefined;
    const branches = Object.hasOwn(seed.branchNames, id) ? seed.branchNames[id] : undefined;
    nodes[id] = {
      ...kept,
      x,
      y,
      ...(name === undefined || name === '' ? {} : { label: name.slice(0, LABEL_MAX) }),
      ...(branches === undefined ? {} : { branch_labels: { ...branches } }),
    };
  }
  const trigger = placeOf(TRIGGER_ID);
  return {
    ...base,
    nodes,
    trigger: { ...base.trigger, x: trigger.x, y: trigger.y },
  };
}
