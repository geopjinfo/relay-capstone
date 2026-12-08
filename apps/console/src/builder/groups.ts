import type { WorkflowUi } from '@relay/contract';
import type { StepNode } from './graph-model.js';
import { CARD } from './layout.js';

export type Group = WorkflowUi['groups'][number];

/** The sidecar's group caps (REQ-313). */
export const GROUPS_MAX = 200;
export const GROUP_LABEL_MAX = 120;

// Room around the grouped cards, with more on top for the group's name.
const PAD = 16;
const LABEL_ROOM = 28;

// As with notes, a frame's id can't match an author's step id.
const PREFIX = '\u0000group:';

/** The name a group is shown by; the contract allows an empty one. */
export const groupName = (group: Group): string =>
  group.label.trim() === '' ? 'Unnamed group' : group.label;

/**
 * The steps in each group. A deleted step keeps its group so undo brings it back grouped, so
 * only steps in `live` count.
 */
export function membersOf(
  groupOf: Readonly<Record<string, string>>,
  live?: ReadonlySet<string>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [step, group] of Object.entries(groupOf)) {
    // '' is a step ungrouped here (see uiFor).
    if (group === '' || (live !== undefined && !live.has(step))) continue;
    out.set(group, [...(out.get(group) ?? []), step]);
  }
  return out;
}

/**
 * A frame behind each group's drawn cards, sized to them as they are now. Frames are drawn, not
 * edited: they can't be focused, selected or moved, and a group with no drawn card has none.
 */
export function groupFrames(
  cards: readonly StepNode[],
  groups: readonly Group[],
  groupOf: Readonly<Record<string, string>>,
): StepNode[] {
  const members = membersOf(groupOf);
  const byId = new Map(cards.map((c) => [c.id, c]));
  return groups.flatMap((group) => {
    const drawn = (members.get(group.id) ?? []).flatMap((id) => {
      const card = byId.get(id);
      return card === undefined ? [] : [card];
    });
    if (drawn.length === 0) return [];
    const left = Math.min(...drawn.map((c) => c.position.x)) - PAD;
    const top = Math.min(...drawn.map((c) => c.position.y)) - PAD - LABEL_ROOM;
    const right = Math.max(...drawn.map((c) => c.position.x + (c.width ?? CARD.width))) + PAD;
    const bottom = Math.max(...drawn.map((c) => c.position.y + (c.height ?? CARD.height))) + PAD;
    const count = members.get(group.id)?.length ?? 0;
    const frame: StepNode = {
      id: `${PREFIX}${group.id}`,
      type: 'frame',
      position: { x: left, y: top },
      width: right - left,
      height: bottom - top,
      zIndex: -1,
      data: { kind: 'group', label: groupName(group), type: null, goesTo: '', current: false },
      draggable: false,
      selectable: false,
      focusable: false,
      connectable: false,
      deletable: false,
      ariaRole: 'group' as const,
      ariaLabel: `Group: ${groupName(group)}, ${String(count)} ${count === 1 ? 'step' : 'steps'}`,
      // React Flow describes every node with the move help; a frame can't be moved.
      domAttributes: { 'aria-describedby': undefined },
    };
    return [frame];
  });
}

/** As `mergeNotes`: these groups, plus any another tab added that this page never had. */
export function mergeGroups(
  stored: readonly Group[],
  ours: readonly Group[],
  known: ReadonlySet<string>,
): Group[] {
  const mine = new Set(ours.map((g) => g.id));
  const theirs = stored.filter((g) => !mine.has(g.id) && !known.has(g.id));
  return [...ours, ...theirs].slice(0, GROUPS_MAX);
}

export function newGroupId(taken: readonly Group[]): string {
  const used = new Set(taken.map((g) => g.id));
  for (;;) {
    const id = `group_${crypto.randomUUID().slice(0, 8)}`;
    if (!used.has(id)) return id;
  }
}

/**
 * The groups that still have a step, counting deleted ones so undo brings them back grouped;
 * the rest go, so empty groups don't pile up.
 */
export function withMembers(
  groups: readonly Group[],
  groupOf: Readonly<Record<string, string>>,
): Group[] {
  const members = membersOf(groupOf);
  return groups.filter((g) => (members.get(g.id)?.length ?? 0) > 0);
}

/** "Group 3": the first number no group's name uses yet. */
export function nextGroupLabel(groups: readonly Group[]): string {
  const names = new Set(groups.map((g) => g.label));
  let n = groups.length + 1;
  while (names.has(`Group ${String(n)}`)) n += 1;
  return `Group ${String(n)}`;
}
