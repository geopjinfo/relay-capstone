/** How many edits undo can step back through. */
export const HISTORY_DEPTH = 100;

/** The builder's undo and redo stacks around the definition shown (REQ-316). */
export interface History<T> {
  readonly past: readonly T[];
  readonly present: T;
  readonly future: readonly T[];
  /** The field the last edit typed into; the next edit to it amends that edit (REQ-318). */
  readonly typing?: string;
  readonly typingBase?: T;
}

export function startHistory<T>(present: T): History<T> {
  return { past: [], present, future: [] };
}

interface RecordOptions<T> {
  readonly sameAsTypingBase?: (a: T, b: T) => boolean;
}

/**
 * A new edit: the old present joins the past, the oldest falling off, and redo is gone. An edit
 * typed into the same field as the one before replaces it, so undo takes back a whole value and
 * not one keystroke.
 */
export function record<T>(
  history: History<T>,
  next: T,
  typing?: string,
  options: RecordOptions<T> = {},
): History<T> {
  if (Object.is(next, history.present)) return history;
  if (typing !== undefined && history.typing === typing) {
    const base = history.typingBase;
    if (base !== undefined && options.sameAsTypingBase?.(next, base) === true) {
      return { past: history.past.slice(0, -1), present: base, future: [] };
    }
    return {
      past: history.past,
      present: next,
      future: [],
      typing,
      ...(base === undefined ? {} : { typingBase: base }),
    };
  }
  const past = [...history.past, history.present];
  return {
    past: past.slice(Math.max(0, past.length - HISTORY_DEPTH)),
    present: next,
    future: [],
    ...(typing === undefined ? {} : { typing, typingBase: history.present }),
  };
}

export function undo<T>(history: History<T>): History<T> {
  const previous = history.past.at(-1);
  if (previous === undefined) return history;
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
  };
}

export function redo<T>(history: History<T>): History<T> {
  const [next, ...rest] = history.future;
  if (next === undefined) return history;
  return { past: [...history.past, history.present], present: next, future: rest };
}

export const canUndo = (history: History<unknown>): boolean => history.past.length > 0;
export const canRedo = (history: History<unknown>): boolean => history.future.length > 0;
