import type { JSX } from 'react';

/** A field hint under an AI settings form field. */
export const HINT = 'm-0 text-sm text-fg-muted';
/** A field's problem line. */
const PROBLEM = 'm-0 text-sm text-danger-text';

/** Where a field's problem shows, and the attributes that tie it to the field. */
export function problemOf(
  id: string,
  problem: { field: string; message: string } | null,
  field: string,
): { message: string | null; attrs: { 'aria-invalid'?: true; 'aria-describedby'?: string } } {
  if (problem?.field !== field) return { message: null, attrs: {} };
  return {
    message: problem.message,
    attrs: { 'aria-invalid': true, 'aria-describedby': `${id}-${field}-problem` },
  };
}

export function Problem(props: {
  id: string;
  field: string;
  message: string | null;
}): JSX.Element | null {
  if (props.message === null) return null;
  return (
    <p id={`${props.id}-${props.field}-problem`} className={PROBLEM}>
      {props.message}
    </p>
  );
}
