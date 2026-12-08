import type { WorkflowUi } from '@relay/contract';
import type { CardPosition } from './card-position.js';
import type { StepNode } from './graph-model.js';

export type Note = WorkflowUi['notes'][number];

/** The sidecar's note caps (REQ-313). */
export const NOTE_TEXT_MAX = 4_000;
export const NOTES_MAX = 200;
/**
 * All notes' text together. 200 full notes would pass the layout's 448 KiB, and an oversized
 * layout saves nothing at all, steps included; 80,000 characters stay under it with room for
 * 1,000 placed and named steps.
 */
export const NOTES_TEXT_BUDGET = 80_000;

/** Characters the notes have left, all together. */
export function notesRoom(notes: readonly Note[]): number {
  return Math.max(0, NOTES_TEXT_BUDGET - notes.reduce((sum, n) => sum + n.text.length, 0));
}
export const NOTE_SIZE = { w: 220, h: 96 };

// Step ids are the author's, so a note's card id starts with a character no step id can hold.
const PREFIX = '\u0000note:';

export const noteCardId = (id: string): string => `${PREFIX}${id}`;

/** The note id a card id stands for, or null for a step's card. */
export function noteIdOf(cardId: string): string | null {
  return cardId.startsWith(PREFIX) ? cardId.slice(PREFIX.length) : null;
}

/** The first line, cut short: how a note is named to a screen reader and in the Notes list. */
export function noteName(text: string): string {
  const line = text.trim().split('\n')[0]?.trim() ?? '';
  if (line === '') return 'Empty note';
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

// Keyed by the note, so writing in one note redraws that card, not every note.
const cardsOf = new WeakMap<Note, StepNode>();

/** Notes as cards among the steps: moved and selected like a step, never linked to one. */
export function noteCards(notes: readonly Note[]): StepNode[] {
  return notes.map((note, i) => {
    const known = cardsOf.get(note);
    // The number matches the Notes list, so two notes that start alike can be told apart.
    const ariaLabel = `Note ${String(i + 1)}: ${noteName(note.text)}`;
    if (known !== undefined && known.ariaLabel === ariaLabel) return known;
    const card: StepNode = {
      id: noteCardId(note.id),
      type: 'note',
      position: { x: note.x, y: note.y },
      // A set size, as steps have, so React Flow draws it without measuring it first.
      width: note.w,
      height: note.h,
      data: {
        kind: 'note',
        label: noteName(note.text),
        text: note.text,
        type: null,
        goesTo: '',
        current: false,
      },
      draggable: true,
      connectable: false,
      deletable: false,
      selectable: true,
      focusable: true,
      ariaRole: 'group' as const,
      ariaLabel,
    };
    cardsOf.set(note, card);
    return card;
  });
}

/** Notes moved on the canvas, at their new places; the rest unchanged. */
export function movedNotes(
  notes: readonly Note[],
  landed: ReadonlyMap<string, CardPosition>,
): Note[] {
  return notes.map((n) => {
    const at = landed.get(n.id);
    return at === undefined ? n : { ...n, x: at.x, y: at.y };
  });
}

/**
 * The notes to store over what another tab stored: these, plus any it added that this page never
 * had. A note this page deleted stays deleted, and an edit here wins over one there.
 */
export function mergeNotes(
  stored: readonly Note[],
  ours: readonly Note[],
  known: ReadonlySet<string>,
): Note[] {
  const mine = new Set(ours.map((n) => n.id));
  const merged = [...ours];
  let room = notesRoom(ours);
  // Theirs join only while the count and the text budget allow, so the merge still saves.
  for (const n of stored) {
    if (merged.length >= NOTES_MAX) break;
    if (mine.has(n.id) || known.has(n.id) || n.text.length > room) continue;
    merged.push(n);
    room -= n.text.length;
  }
  return merged;
}

/** A fresh note id within the sidecar's 64 characters. */
export function newNoteId(taken: readonly Note[]): string {
  const used = new Set(taken.map((n) => n.id));
  for (;;) {
    const id = `note_${crypto.randomUUID().slice(0, 8)}`;
    if (!used.has(id)) return id;
  }
}
