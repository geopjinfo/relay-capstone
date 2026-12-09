import { useId, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { FormDialog } from '../components/form-dialog.js';
import type { DataField, DataSource } from './data-sources.js';

export const SOME_PATHS =
  'Only on some paths: on the others this value is missing and the step fails.';

/**
 * "Insert data…" (REQ-319): what the step can read, grouped by where it comes from, each field
 * with its friendly name and a sample value. Native radios, as in the step picker, so a screen
 * reader hears the group, the field, the sample and the path in that order.
 */
export function DataPicker(props: {
  open: boolean;
  /** The field the data goes into, for the title. */
  field: string;
  sources: readonly DataSource[];
  notice?: string;
  returnFocus: boolean;
  onPick: (path: string) => void;
  onCancel: () => void;
}): JSX.Element {
  const [filter, setFilter] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const filterId = useId();
  const listId = useId();
  const words = filter.trim().toLowerCase();
  const matches = (s: DataSource, f: DataField): boolean =>
    words === '' ||
    f.label.toLowerCase().includes(words) ||
    f.path.toLowerCase().includes(words) ||
    s.name.toLowerCase().includes(words);
  // A closed picker shows nothing, and building every field of 200 steps on each key press in the
  // step's settings is what made typing slow (D-1902).
  const shown = props.open
    ? props.sources
        .map((s) => ({ source: s, fields: s.fields.filter((f) => matches(s, f)) }))
        .filter((g) => g.fields.length > 0)
    : [];
  const all = shown.flatMap((g) => g.fields);
  // A pick the filter now hides isn't one the person can see, so it can't be inserted.
  const chosen = all.some((f) => f.path === picked) ? picked : null;
  const reset = (): void => {
    setFilter('');
    setPicked(null);
  };
  const pick = (path: string): void => {
    reset();
    props.onPick(path);
  };
  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      list.current?.querySelector<HTMLInputElement>('input[type="radio"]')?.focus();
    } else if (e.key === 'Enter' && chosen === null) {
      e.preventDefault();
      const [only] = all;
      if (all.length === 1 && only !== undefined) pick(only.path);
    }
  };
  return (
    <FormDialog
      open={props.open}
      title={`Insert data into ${props.field}`}
      description="Pick a value from the input or from a step that runs before this one. It goes in where the cursor was."
      submit="Insert"
      submitDisabled={chosen === null}
      returnFocus={props.returnFocus}
      onCancel={() => {
        reset();
        props.onCancel();
      }}
      onSubmit={() => {
        if (chosen !== null) pick(chosen);
      }}
    >
      <label htmlFor={filterId} className="grid gap-1 text-sm">
        Filter data
        <input
          id={filterId}
          type="search"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
          }}
          onKeyDown={onSearchKey}
          className="rounded-control border px-2 py-1"
        />
      </label>
      {props.notice !== undefined && <p className="m-0 text-sm text-fg-muted">{props.notice}</p>}
      <div ref={list} className="grid max-h-80 gap-3 overflow-y-auto">
        {all.length === 0 && <p className="m-0 text-sm text-fg-muted">No data matches.</p>}
        {shown.map(({ source, fields }, g) => {
          const from = source.kind === 'trigger' ? 'Input' : `Step: ${source.name}`;
          // Ids by position: a step may well be called `input`, so no name is safe as a key.
          const groupId = `${listId}-${String(g)}`;
          return (
            <fieldset key={groupId} className="m-0 grid gap-1 border-0 p-0">
              <legend className="mb-1 text-sm font-medium">
                {from}
                {source.availability === 'some_paths' && (
                  <span className="block text-xs font-normal text-warning-text">{SOME_PATHS}</span>
                )}
              </legend>
              {/* Arrow keys move across groups, so each radio names its source itself; hidden, since
                  the legend already says it to anyone browsing. */}
              <span id={`${groupId}-from`} hidden>
                {`from ${from}${source.availability === 'some_paths' ? ', only on some paths' : ''}`}
              </span>
              {fields.map((f, i) => {
                // The name says what and where from; the example and path describe it, so a
                // screen reader says them after a pause instead of run together.
                const id = `${groupId}-${String(i)}`;
                return (
                  <label key={f.path} className="flex items-start gap-2 text-sm">
                    <input
                      type="radio"
                      name="data-path"
                      value={f.path}
                      checked={picked === f.path}
                      aria-labelledby={`${id}-name ${groupId}-from`}
                      aria-describedby={
                        f.sample === undefined ? `${id}-path` : `${id}-sample ${id}-path`
                      }
                      onChange={() => {
                        setPicked(f.path);
                      }}
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter') return;
                        e.preventDefault();
                        pick(f.path);
                      }}
                    />
                    <span className="grid min-w-0 flex-1">
                      <span id={`${id}-name`}>{f.label}</span>
                      {f.sample !== undefined && (
                        <span id={`${id}-sample`} className="truncate text-xs text-fg-muted">
                          {`Example: ${f.sample}`}
                        </span>
                      )}
                      <span id={`${id}-path`} className="truncate font-mono text-xs text-fg-muted">
                        {f.path}
                      </span>
                    </span>
                  </label>
                );
              })}
            </fieldset>
          );
        })}
      </div>
    </FormDialog>
  );
}
