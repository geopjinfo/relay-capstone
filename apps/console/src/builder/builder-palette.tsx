import { Dialog } from '@base-ui/react/dialog';
import { useId, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { buttonClass } from '../components/button.js';
import type { PaletteStep } from './step-palette.js';

/** One thing the builder palette can do: a builder action, or add one kind of step. */
export interface BuilderCommand {
  readonly id: string;
  readonly label: string;
  /** The key that does the same, or where a step lands. */
  readonly hint: string;
}

export type BuilderDialog = 'palette' | 'help' | null;

/**
 * The builder palette's commands (REQ-514): the actions first, then one "Add …" per catalog
 * step, landing after the selected step or at the start. An action that can't run now (nothing
 * to undo, no single step to add after) is left out rather than shown and refused.
 */
export function builderCommands(options: {
  steps: readonly PaletteStep[];
  /** Where an added step lands ("after classify"), or null when it can't be placed. */
  where: string | null;
  canUndo: boolean;
  canRedo: boolean;
  /** How many steps are selected, for Delete. */
  selected: number;
}): BuilderCommand[] {
  const { steps, where, canUndo, canRedo, selected } = options;
  const actions: BuilderCommand[] = [
    ...(canUndo ? [{ id: 'undo', label: 'Undo', hint: 'Ctrl Z' }] : []),
    ...(canRedo ? [{ id: 'redo', label: 'Redo', hint: 'Ctrl Shift Z' }] : []),
    ...(selected > 0
      ? [
          {
            id: 'delete',
            label: selected === 1 ? 'Delete the selected step' : 'Delete the selected steps',
            hint: 'Delete',
          },
        ]
      : []),
    { id: 'publish', label: 'Publish…', hint: '' },
    { id: 'help', label: 'Show builder shortcuts', hint: '?' },
  ];
  const adds: BuilderCommand[] =
    where === null
      ? []
      : steps.map((s) => ({ id: `add:${s.type}`, label: `Add ${s.name}`, hint: where }));
  return [...actions, ...adds];
}

/** Commands whose label holds every typed word, in any order, ignoring case. */
export function filterBuilderCommands(
  commands: readonly BuilderCommand[],
  query: string,
): BuilderCommand[] {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== '');
  return commands.filter((c) => words.every((w) => c.label.toLowerCase().includes(w)));
}

/** The keys the builder adds to the console's own (REQ-514), as `?` lists them here. */
export const BUILDER_SHORTCUTS: readonly { keys: string; does: string }[] = [
  { keys: 'Ctrl K', does: 'Open the builder palette: add a step or run an action' },
  { keys: 'Ctrl Z', does: 'Undo (canvas or Steps list; in a field it undoes your typing)' },
  { keys: 'Ctrl Shift Z, Ctrl Y', does: 'Redo' },
  { keys: 'Ctrl C, Ctrl V', does: 'Copy the selected steps, paste after the selection' },
  { keys: 'Enter or Space', does: 'Select the focused card' },
  { keys: 'Shift Enter', does: 'Add a step to the selection or take it out' },
  { keys: 'Arrow keys, Home, End', does: 'Go to the next, first or last card or row' },
  { keys: 'Arrow keys on a selected card', does: 'Move the card' },
  { keys: 'Delete or Backspace', does: 'Delete the selected steps (Steps list)' },
  { keys: 'Escape', does: 'Clear the selection (Steps list)' },
  { keys: '?', does: 'Show this list (canvas or Steps list)' },
];

const POPUP =
  'fixed top-[15vh] left-1/2 grid max-h-[70vh] w-[36rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 gap-3 overflow-hidden rounded-dialog border border-border-strong bg-surface p-4 text-fg';

function Palette(props: {
  searchId: string;
  commands: readonly BuilderCommand[];
  notice: string | null;
  onPick: (id: string) => void;
}): JSX.Element {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const shown = filterBuilderCommands(props.commands, query);
  const at = Math.min(active, shown.length - 1);
  const chosen = at >= 0 ? shown[at] : undefined;
  const optionId = (i: number): string => `${listId}-${String(i)}`;

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    const last = shown.length - 1;
    // Home and End stay the text field's own: they move the caret.
    const move = { ArrowDown: at + 1, ArrowUp: at - 1 }[e.key];
    if (move !== undefined && last >= 0) {
      e.preventDefault();
      const next = Math.max(0, Math.min(last, move));
      setActive(next);
      document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && chosen !== undefined) {
      e.preventDefault();
      props.onPick(chosen.id);
    }
  };

  return (
    <>
      <Dialog.Title className="m-0 text-base">Builder palette</Dialog.Title>
      <Dialog.Description className="sr-only">
        Type to filter, Up and Down to choose, Enter to run.
      </Dialog.Description>
      <input
        id={props.searchId}
        type="text"
        role="combobox"
        aria-label="Search builder actions and steps"
        aria-expanded={shown.length > 0}
        aria-controls={shown.length > 0 ? listId : undefined}
        aria-activedescendant={chosen === undefined ? undefined : optionId(at)}
        aria-autocomplete="list"
        autoComplete="off"
        className="rounded-control border border-border-strong bg-bg px-2 py-1"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
      />
      {/* An empty listbox fails axe's required-children rule, so it only renders with options. */}
      {shown.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Builder actions and steps"
          className="m-0 grid list-none gap-0.5 overflow-y-auto p-0"
        >
          {shown.map((c, i) => (
            <li
              key={c.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === at}
              className="flex cursor-pointer justify-between gap-3 rounded-control px-2 py-1 aria-selected:bg-hover"
              onMouseMove={() => {
                setActive(i);
              }}
              onClick={() => {
                props.onPick(c.id);
              }}
            >
              <span>{c.label}</span>
              <span className="text-sm text-fg-muted">{c.hint}</span>
            </li>
          ))}
        </ul>
      )}
      {props.notice !== null && <p className="m-0 text-sm">{props.notice}</p>}
      <p role="status" className="m-0 text-sm text-fg-muted empty:hidden">
        {shown.length === 0 ? 'Nothing matches.' : ''}
      </p>
    </>
  );
}

/**
 * The builder palette and its shortcut list (REQ-514), one modal dialog so focus stays inside
 * while it is open. A pick runs once the dialog has let go of focus, so the action (which may
 * move focus itself, to a new step's settings) isn't fought by the focus trap.
 */
export function BuilderPalette(props: {
  open: BuilderDialog;
  commands: readonly BuilderCommand[];
  /** Said while the catalog loads or after it failed, when no step can be listed. */
  notice: string | null;
  onOpenChange: (open: BuilderDialog) => void;
  /** Runs a picked command; true when it placed focus itself. */
  onRun: (id: string) => boolean;
}): JSX.Element {
  const { open, onOpenChange } = props;
  const pending = useRef<string | null>(null);
  const searchId = useId();
  return (
    <Dialog.Root
      open={open !== null}
      onOpenChange={(next) => {
        if (!next) onOpenChange(null);
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 scrim" />
        <Dialog.Popup
          initialFocus={() => (open === 'palette' ? document.getElementById(searchId) : true)}
          finalFocus={() => {
            const id = pending.current;
            pending.current = null;
            if (id === null) return true;
            return !props.onRun(id);
          }}
          className={POPUP}
        >
          {open === 'palette' && (
            <Palette
              searchId={searchId}
              commands={props.commands}
              notice={props.notice}
              onPick={(id) => {
                if (id === 'help') {
                  onOpenChange('help');
                  return;
                }
                pending.current = id;
                onOpenChange(null);
              }}
            />
          )}
          {open === 'help' && (
            <>
              <Dialog.Title className="m-0 text-base">Builder shortcuts</Dialog.Title>
              <Dialog.Description className="m-0 text-sm text-fg-muted">
                On a Mac, Cmd stands in for Ctrl. Single keys work with focus on the canvas or in
                the Steps list, never in a field.
              </Dialog.Description>
              <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                {BUILDER_SHORTCUTS.map((s) => (
                  <div key={s.keys} className="contents">
                    <dt className="font-mono">{s.keys}</dt>
                    <dd className="m-0">{s.does}</dd>
                  </div>
                ))}
              </dl>
              <div className="flex justify-end">
                <Dialog.Close className={buttonClass('secondary')}>Close</Dialog.Close>
              </div>
            </>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
