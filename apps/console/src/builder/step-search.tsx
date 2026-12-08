import { useId, useState, type JSX, type KeyboardEvent } from 'react';

export interface FindableStep {
  readonly id: string;
  readonly label: string;
  readonly name?: string;
  readonly type: string | null;
}

/** The most matches the list shows; the status line counts the rest. */
export const STEP_SEARCH_LIMIT = 20;

/**
 * Steps whose name, id or type holds every word of the query, case folded, in the order given.
 * Words rather than one string, so "send slack" finds "Send the Slack message".
 */
export function findSteps(steps: readonly FindableStep[], query: string): FindableStep[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  return steps.filter((s) => {
    const text = `${s.name ?? ''} ${s.label} ${s.type ?? ''}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/**
 * "Find a step" on the builder canvas (REQ-326 part two): a combobox over every step, including
 * those a collapsed branch hides. Choosing one hands it to `onGo`, which brings it into view and
 * focuses its card.
 */
export function StepSearch(props: {
  steps: readonly FindableStep[];
  onGo: (id: string) => void;
  /** Developer view adds each match's id and type; Simple view shows names only (ADR-0003). */
  developer: boolean;
}): JSX.Element {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputId = useId();
  const listId = useId();
  const matches = findSteps(props.steps, query);
  const shown = matches.slice(0, STEP_SEARCH_LIMIT);
  const at = Math.min(active, shown.length - 1);
  const chosen = at >= 0 ? shown[at] : undefined;
  // Ids are the author's text, so options are keyed by position, not id.
  const optionId = (i: number): string => `${listId}-${String(i)}`;

  const go = (step: FindableStep): void => {
    setQuery('');
    setActive(0);
    props.onGo(step.id);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    const last = shown.length - 1;
    const move = { ArrowDown: at + 1, ArrowUp: at - 1 }[e.key];
    if (move !== undefined && last >= 0) {
      e.preventDefault();
      setActive(Math.max(0, Math.min(last, move)));
    } else if (e.key === 'Enter' && chosen !== undefined) {
      e.preventDefault();
      go(chosen);
    } else if (e.key === 'Escape' && query !== '') {
      // Clears the search only; a second Escape is left to whatever holds the canvas.
      e.preventDefault();
      e.stopPropagation();
      setQuery('');
      setActive(0);
    }
  };

  const status =
    query.trim() === ''
      ? ''
      : matches.length === 0
        ? 'No step matches.'
        : matches.length > shown.length
          ? `${String(matches.length)} steps match; the first ${String(shown.length)} are listed.`
          : `${String(matches.length)} ${matches.length === 1 ? 'step matches' : 'steps match'}.`;

  return (
    <div className="step-search nopan nodrag nowheel grid w-64 max-w-full gap-1 rounded-control border bg-bg p-1.5 text-sm">
      <label htmlFor={inputId} className="sr-only">
        Find a step
      </label>
      <input
        id={inputId}
        type="search"
        role="combobox"
        aria-expanded={shown.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={chosen === undefined ? undefined : optionId(at)}
        autoComplete="off"
        spellCheck={false}
        value={query}
        placeholder="Find a step"
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
        className="rounded-control border border-border-strong bg-bg px-2 py-1 text-fg"
      />
      {shown.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Matching steps"
          className="m-0 grid max-h-60 list-none gap-0.5 overflow-y-auto p-0"
        >
          {shown.map((step, i) => (
            <li
              key={step.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === at}
              ref={i === at ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
              onPointerMove={() => {
                setActive(i);
              }}
              onClick={() => {
                go(step);
              }}
              className="grid cursor-pointer rounded-control px-2 py-1 aria-selected:bg-subtle"
            >
              <span>{step.name ?? step.label}</span>
              {props.developer && (
                <span className="font-mono text-xs text-fg-muted">
                  {step.name === undefined ? '' : `${step.label} · `}
                  {step.type ?? ''}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {/* Mounted empty so new text is announced; no status role, the builder already has one. */}
      <p aria-live="polite" aria-atomic="true" className="m-0 text-xs text-fg-muted empty:hidden">
        {status}
      </p>
    </div>
  );
}
