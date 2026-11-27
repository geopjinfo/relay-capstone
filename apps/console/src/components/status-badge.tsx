import type { JSX } from 'react';

/** Status as text first; colour comes from the data attribute and only repeats it (REQ-041). */
export function StatusBadge(props: { status: string }): JSX.Element {
  return (
    <span className="status-badge" data-status={props.status}>
      {props.status}
    </span>
  );
}
