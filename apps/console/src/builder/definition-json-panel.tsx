import { useCallback, useId, useRef, useState, type JSX } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { Button } from '../components/button.js';
import { JsonView } from '../components/json-view.js';
import { canonicalJson, parseDefinitionJson } from './definition-json.js';

/**
 * The builder's JSON developer view (REQ-324): the draft as canonical JSON in a `<textarea>`,
 * in step with the canvas both ways. Text that the canvas can't draw pauses the sync, says why,
 * and leaves the draft as it was until the text is fixed or discarded.
 */
const BEHIND =
  'the draft changed elsewhere after this text was written. Discard your JSON edits to carry on from it.';

export function DefinitionJsonPanel(props: {
  definition: WorkflowDefinition;
  /** The layout sidecar's plain names, shown apart: they aren't part of the definition. */
  ui: Readonly<Record<string, unknown>>;
  onApply: (definition: WorkflowDefinition) => void;
  onLeave: () => void;
}): JSX.Element {
  const { definition } = props;
  const id = useId();
  const [state, setState] = useState<{
    text: string;
    synced: WorkflowDefinition;
    paused: string | null;
  }>(() => ({ text: canonicalJson(definition), synced: definition, paused: null }));
  // A change from the canvas, undo or a fix rewrites the text, unless it holds an unfinished edit.
  if (state.synced !== definition && state.paused === null) {
    setState({ text: canonicalJson(definition), synced: definition, paused: null });
  }
  const behind = state.synced !== definition;
  const box = useRef<HTMLTextAreaElement>(null);

  return (
    <section aria-labelledby={`${id}-title`} className="grid gap-2 text-sm">
      <h2 id={`${id}-title`} className="m-0 text-base">
        Definition JSON
      </h2>
      <label htmlFor={id} className="sr-only">
        Definition JSON
      </label>
      <textarea
        ref={box}
        id={id}
        rows={18}
        value={state.text}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-invalid={state.paused !== null}
        aria-describedby={`${id}-status`}
        onChange={(e) => {
          const text = e.target.value;
          const parsed = parseDefinitionJson(text, definition);
          if (!parsed.ok) {
            setState({ text, synced: state.synced, paused: parsed.message });
            return;
          }
          // Text written before a canvas edit would quietly undo it: the newer draft wins.
          if (behind) {
            setState({ text, synced: state.synced, paused: BEHIND });
            return;
          }
          setState({ text, synced: parsed.definition, paused: null });
          props.onApply(parsed.definition);
        }}
        onBlur={props.onLeave}
        className="w-full rounded-control border px-2 py-1 font-mono text-xs leading-5 whitespace-pre"
      />
      {/* Said once per change between paused and in step, not on every key typed. */}
      <p aria-live="polite" className="sr-only">
        {state.paused === null ? 'In step with the canvas.' : 'Canvas paused.'}
      </p>
      <div id={`${id}-status`} className="grid gap-1 text-xs">
        {state.paused === null ? (
          <p className="m-0 text-fg-muted">
            In step with the canvas. Edits apply as you type, and Undo takes back each one. The
            webhook secret shows as [Redacted] and is kept.
          </p>
        ) : (
          <>
            <p className="m-0 text-danger-text">{`Canvas paused: ${state.paused}`}</p>
            {behind && state.paused !== BEHIND && (
              <p className="m-0">
                The draft changed elsewhere while this text has an error, so it can only be
                discarded.
              </p>
            )}
            <Button
              variant="secondary"
              className="justify-self-start"
              onClick={() => {
                setState({ text: canonicalJson(definition), synced: definition, paused: null });
                // The button goes away with the pause; the box is where the work continues.
                box.current?.focus();
              }}
            >
              Discard my JSON edits
            </Button>
          </>
        )}
      </div>
      <details className="text-xs">
        <summary>Names and layout (kept apart from the definition)</summary>
        <JsonView value={props.ui} label="Names and layout" />
      </details>
    </section>
  );
}

const KEY = 'relay.builder.json_view';

/** Whether this browser's person keeps the JSON view open; anything unreadable reads as closed. */
export function useJsonViewPreference(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(() => {
    try {
      return window.localStorage.getItem(KEY) === 'open';
    } catch {
      return false;
    }
  });
  const save = useCallback((next: boolean) => {
    setOpen(next);
    try {
      if (next) window.localStorage.setItem(KEY, 'open');
      else window.localStorage.removeItem(KEY);
    } catch {
      // Storage can be off (private mode); the toggle still works for this page.
    }
  }, []);
  return [open, save];
}
