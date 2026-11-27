import type { JSX } from 'react';

/** Untrusted data as escaped text only: no HTML, no markdown (REQ-040). */
export function JsonView(props: { value: unknown; label: string }): JSX.Element {
  const text = props.value === undefined ? 'none' : JSON.stringify(props.value, null, 2);
  return (
    // A named, focusable region, so a keyboard user can scroll a long body and hear what it is.
    <pre role="region" aria-label={props.label} tabIndex={0}>
      {text}
    </pre>
  );
}
