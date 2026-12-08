import { useState, type JSX } from 'react';
import { Button } from '../components/button.js';
import { plainText } from '@relay/contract/narrate';
import type { RefState } from './data-sources.js';
import { templateParts, type TemplatePart } from './template-parts.js';

type RefPart = Extract<TemplatePart, { kind: 'ref' }>;

// Words first: the chip's colour only repeats what they say.
const STATE: Readonly<Record<RefState, { words: string; tone: string }>> = {
  ok: { words: '', tone: 'border-border bg-subtle' },
  some_paths: {
    words: 'only on some paths',
    tone: 'border-warning-solid bg-warning-subtle text-warning-text',
  },
  never: {
    words: 'never runs before this step',
    tone: 'border-danger-solid bg-danger-subtle text-danger-text',
  },
  missing_step: {
    words: "that step doesn't exist",
    tone: 'border-danger-solid bg-danger-subtle text-danger-text',
  },
  not_data: {
    words: 'not data: only input and step output can be read',
    tone: 'border-danger-solid bg-danger-subtle text-danger-text',
  },
};

/**
 * The data a field reads, as chips under it (REQ-319, D-980): each `{{...}}` by name with what
 * it means for this step, "Show raw" for the template text, and a remove button per chip. The
 * field above stays the place to type, so the chips never take a keystroke or a paste.
 */
export function TemplateChips(props: {
  field: string;
  text: string;
  label: (part: RefPart) => string;
  state: (part: RefPart) => RefState;
  onRemove: (part: RefPart) => void;
}): JSX.Element | null {
  const [raw, setRaw] = useState(false);
  const refs = templateParts(props.text).filter((p): p is RefPart => p.kind === 'ref');
  if (refs.length === 0) return null;
  return (
    <div role="group" aria-label={`Data in ${props.field}`} className="grid gap-1">
      <ul className="m-0 flex list-none flex-wrap gap-1 p-0">
        {refs.map((part) => {
          const state = STATE[props.state(part)];
          const name = raw ? plainText(part.raw) : props.label(part);
          return (
            <li
              key={`${String(part.start)}:${part.raw}`}
              className={`flex max-w-full items-center gap-1 rounded-control border px-1.5 py-0.5 text-xs ${state.tone}`}
            >
              <span className={`min-w-0 truncate${raw ? ' font-mono' : ''}`}>{name}</span>
              {state.words !== '' && <span>{`(${state.words})`}</span>}
              <button
                type="button"
                className="min-h-6 min-w-6 rounded-control leading-none"
                onClick={() => {
                  props.onRemove(part);
                }}
              >
                <span aria-hidden="true">×</span>
                <span className="sr-only">
                  {`Remove ${name}${state.words === '' ? '' : `, ${state.words}`}`}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <Button
        variant="secondary"
        className="justify-self-start px-2! py-0.5! text-xs"
        aria-pressed={raw}
        onClick={() => {
          setRaw((v) => !v);
        }}
      >
        Show raw
      </Button>
    </div>
  );
}
