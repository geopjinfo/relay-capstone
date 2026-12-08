import { useEffect, useRef, useState, type JSX } from 'react';
import { Button } from '../components/button.js';
import { NOTE_TEXT_MAX, NOTES_MAX, noteName, notesRoom, type Note } from './notes.js';

const SMALL = 'px-2! py-0.5! text-xs';

export interface NotesPanelProps {
  readonly notes: readonly Note[];
  /** The notes after a change to one note's words. */
  readonly onWrite: (id: string, text: string) => void;
  /** Adds a note and returns its id, for focus to go to its text. */
  readonly onAdd: () => string;
  readonly onDelete: (id: string) => void;
  /** Brings the note's card into view on the canvas. */
  readonly onShow: (id: string) => void;
}

/**
 * The canvas notes as a list (REQ-326 part four): where they're written, read and deleted by
 * keyboard, while the canvas only places them.
 */
export function NotesPanel(props: NotesPanelProps): JSX.Element {
  const { notes } = props;
  const [focusOn, setFocusOn] = useState<{ id: string } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusOn === null) return;
    const box = [...(list.current?.querySelectorAll('textarea') ?? [])].find(
      (t) => t.dataset['note'] === focusOn.id,
    );
    if (box === undefined) add.current?.focus();
    else box.focus();
  }, [focusOn]);
  const room = notesRoom(notes);
  const full = notes.length >= NOTES_MAX || room === 0;
  return (
    <section aria-labelledby="canvas-notes" className="grid gap-2 rounded-control border p-3">
      <h2 id="canvas-notes" className="m-0 text-base">
        Notes
      </h2>
      <p className="m-0 text-sm text-fg-muted">
        Notes sit on the canvas for people reading the workflow. Runs never see them. Move a note on
        the canvas like a step.
      </p>
      {notes.length > 0 && (
        <ul ref={list} className="m-0 grid list-none gap-2 p-0">
          {notes.map((note, i) => {
            const n = String(i + 1);
            return (
              <li key={note.id} className="grid gap-1">
                <label htmlFor={`note-${note.id}`} className="text-sm font-medium">
                  {`Note ${n}`}
                </label>
                <textarea
                  id={`note-${note.id}`}
                  data-note={note.id}
                  className="min-h-16 rounded-control border px-2 py-1 text-sm"
                  value={note.text}
                  maxLength={Math.min(NOTE_TEXT_MAX, note.text.length + room)}
                  onChange={(e) => {
                    props.onWrite(note.id, e.target.value);
                  }}
                />
                <div className="flex flex-wrap gap-1">
                  <Button
                    variant="secondary"
                    className={SMALL}
                    aria-label={`Show on canvas: note ${n}`}
                    onClick={() => {
                      props.onShow(note.id);
                    }}
                  >
                    Show on canvas
                  </Button>
                  <Button
                    variant="secondary"
                    className={SMALL}
                    aria-label={`Delete note ${n}: ${noteName(note.text)}`}
                    onClick={() => {
                      const next = notes[i + 1] ?? notes[i - 1];
                      props.onDelete(note.id);
                      setFocusOn({ id: next?.id ?? '' });
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={add}
          variant="secondary"
          className={`${SMALL} justify-self-start`}
          disabled={full}
          onClick={() => {
            setFocusOn({ id: props.onAdd() });
          }}
        >
          Add a note
        </Button>
        {notes.length >= NOTES_MAX ? (
          <span className="text-sm text-fg-muted">{`A workflow keeps up to ${String(NOTES_MAX)} notes.`}</span>
        ) : (
          room < NOTE_TEXT_MAX && (
            <span className="text-sm text-fg-muted">
              {`The notes have room for ${room.toLocaleString('en')} more characters.`}
            </span>
          )
        )}
      </div>
    </section>
  );
}
