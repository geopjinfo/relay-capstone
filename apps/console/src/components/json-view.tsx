import type { JSX } from 'react';

/** Untrusted data as escaped text only: no HTML, no markdown (REQ-040). */
export function JsonView(props: { value: unknown; label: string }): JSX.Element {
  const text = props.value === undefined ? 'none' : JSON.stringify(props.value, null, 2);
  return (
    // A named, focusable group (not a landmark, since a run page has many), so a keyboard user can scroll a long body and hear what it is.
    <pre role="group" aria-label={props.label} tabIndex={0}>
      {text}
    </pre>
  );
}

/** Untrusted plain text, such as a model's raw reply, shown as is and escaped (REQ-040). */
export function TextView(props: { value: string; label: string }): JSX.Element {
  return (
    <pre role="group" aria-label={props.label} tabIndex={0}>
      {props.value}
    </pre>
  );
}
