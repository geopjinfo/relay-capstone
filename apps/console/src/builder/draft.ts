import type { WorkflowDefinition } from '@relay/contract';
import type { CardPosition } from './card-position.js';
import { record, type History } from './history.js';
import type { Note } from './notes.js';

/** What undo and redo step through: the steps, and where their cards and the notes sit. */
export interface Draft {
  readonly definition: WorkflowDefinition;
  readonly pinned: Readonly<Record<string, CardPosition>>;
  readonly notes: readonly Note[];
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
 * went) starts on the layout, not where the old card was left.
 */
export function withDefinition(
  history: History<Draft>,
  definition: WorkflowDefinition,
  typing?: string,
): History<Draft> {
  const before = history.present;
  if (definition === before.definition) return history;
  const had = new Set(before.definition.nodes.map((n) => n.id));
  const reused = new Set(
    definition.nodes
      .filter((n) => !had.has(n.id) && Object.hasOwn(before.pinned, n.id))
      .map((n) => n.id),
  );
  const pinned =
    reused.size === 0
      ? before.pinned
      : Object.fromEntries(Object.entries(before.pinned).filter(([id]) => !reused.has(id)));
  return record(history, { ...before, definition, pinned }, typing, {
    sameAsTypingBase: sameDraft,
  });
}
