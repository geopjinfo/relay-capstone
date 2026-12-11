import type { WorkflowDefinition } from '@relay/contract';
import type { CardPosition } from './card-position.js';
import type { BranchNames } from './condition-model.js';
import type { Group } from './groups.js';
import { record, type History } from './history.js';
import type { Note } from './notes.js';

/**
 * What undo and redo step through: the steps, where their cards and the notes sit, and the
 * names and groups the layout keeps for them.
 */
export interface Draft {
  readonly definition: WorkflowDefinition;
  readonly pinned: Readonly<Record<string, CardPosition>>;
  readonly notes: readonly Note[];
  readonly names: Readonly<Record<string, string>>;
  readonly branchNames: Readonly<Record<string, BranchNames>>;
  readonly groups: readonly Group[];
  /** A deleted step keeps its group here, so undoing the delete brings it back grouped. */
  readonly groupOf: Readonly<Record<string, string>>;
}

function withoutIds<T>(
  byId: Readonly<Record<string, T>>,
  ids: ReadonlySet<string>,
): Readonly<Record<string, T>> {
  if (![...ids].some((id) => Object.hasOwn(byId, id))) return byId;
  return Object.fromEntries(Object.entries(byId).filter(([id]) => !ids.has(id)));
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, stable(item)]),
  );
}

const sameDraft = (a: Draft, b: Draft): boolean =>
  JSON.stringify(stable(a)) === JSON.stringify(stable(b));

/**
 * A definition edit. A step that comes in under an id a deleted step had (`delay` after `delay`
 * went) starts on the layout, unnamed and ungrouped, not where and as the old card was left.
 */
export function withDefinition(
  history: History<Draft>,
  definition: WorkflowDefinition,
  typing?: string,
): History<Draft> {
  const before = history.present;
  if (definition === before.definition) return history;
  const had = new Set(before.definition.nodes.map((n) => n.id));
  const added = new Set(definition.nodes.filter((n) => !had.has(n.id)).map((n) => n.id));
  const next: Draft = {
    ...before,
    definition,
    pinned: withoutIds(before.pinned, added),
    names: withoutIds(before.names, added),
    branchNames: withoutIds(before.branchNames, added),
    groupOf: withoutIds(before.groupOf, added),
  };
  return record(history, next, typing, { sameAsTypingBase: sameDraft });
}

/**
 * A layout edit: a step or branch name, or a group. It is its own undo step, so it also ends a
 * run of arrow presses (REQ-518); one that changes nothing, like leaving a field, records nothing.
 */
export function withLayout(
  history: History<Draft>,
  change: (draft: Draft) => Partial<Omit<Draft, 'definition'>>,
  typing?: string,
): History<Draft> {
  const next = { ...history.present, ...change(history.present) };
  if (sameDraft(next, history.present)) return history;
  return record(history, next, typing, { sameAsTypingBase: sameDraft });
}
