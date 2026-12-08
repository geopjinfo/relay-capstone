import type { JSX } from 'react';

/**
 * The Trace (REQ-305): the logo drawn in the text colour. With `plot`, the line draws itself
 * once on load and the current step arrives after it; the motion preference can cut both
 * (`.trace-plot` in global.css). scripts/brand-assets.mjs holds the same drawing for the files.
 */
export function TraceMark(props: { size?: number; plot?: boolean }): JSX.Element {
  const size = props.size ?? 20;
  return (
    <svg
      className={props.plot === true ? 'trace-plot shrink-0' : 'shrink-0'}
      width={size}
      height={size}
      viewBox="0 0 48 48"
      aria-hidden="true"
      focusable="false"
    >
      <rect
        x="4"
        y="4"
        width="40"
        height="40"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
      />
      <path
        pathLength={1}
        d="M12 32H24V24H36V21"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
      />
      <rect x="8.5" y="28.5" width="7" height="7" fill="currentColor" />
      <rect x="20.5" y="20.5" width="7" height="7" fill="currentColor" />
      <rect
        className="trace-current"
        x="32.5"
        y="12.5"
        width="7"
        height="7"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
      />
    </svg>
  );
}
