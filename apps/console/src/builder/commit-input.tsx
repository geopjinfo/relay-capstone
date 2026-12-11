import { useId, useState, type JSX } from 'react';
import { FIELD_INPUT } from '../components/field.js';

/**
 * A text box that commits on blur or Enter (`live` false) or on every valid keystroke. Text that
 * doesn't pass stays in the box with its reason, and the definition keeps the last good value.
 */
export function Commit(props: {
  label: string;
  value: string;
  check: (text: string) => string | null;
  onCommit: (text: string) => void;
  onLeave: () => void;
  live?: boolean;
  inputMode?: 'decimal' | 'numeric';
  maxLength?: number;
  /** A textarea, where Enter is a new line rather than a commit. */
  multiline?: boolean;
}): JSX.Element {
  const id = useId();
  const [local, setLocal] = useState({ value: props.value, text: props.value });
  const shown = local.value === props.value ? local : { value: props.value, text: props.value };
  if (shown !== local) setLocal(shown);
  const problem = props.check(shown.text);
  const commit = (text: string): void => {
    if (props.check(text) === null && text !== props.value) props.onCommit(text);
  };
  const change = (text: string): void => {
    setLocal({ value: props.value, text });
    if (props.live === true) commit(text);
  };
  const common = {
    id,
    value: shown.text,
    maxLength: props.maxLength,
    'aria-invalid': problem !== null,
    'aria-describedby': problem === null ? undefined : `${id}-error`,
    onBlur: () => {
      commit(shown.text);
      props.onLeave();
    },
  };
  return (
    <div className="grid gap-1 text-sm">
      <label htmlFor={id} className="font-medium">
        {props.label}
      </label>
      {props.multiline === true ? (
        <textarea
          {...common}
          rows={4}
          onChange={(e) => {
            change(e.target.value);
          }}
          className={FIELD_INPUT}
        />
      ) : (
        <input
          {...common}
          inputMode={props.inputMode}
          onChange={(e) => {
            change(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit(shown.text);
          }}
          className={FIELD_INPUT}
        />
      )}
      {problem !== null && (
        <p id={`${id}-error`} className="m-0 text-xs text-danger-text">
          {problem}
        </p>
      )}
    </div>
  );
}
