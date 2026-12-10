import type { JSX } from 'react';

/**
 * "Saved" beside the control that saved (AUDIT settings, D-2272): a check that draws itself once
 * on mount, then the word. Remount it (a new `key`) to draw it again on the next save. With
 * `announce` it is its own polite status; leave that off where the page already announces the
 * save, so a screen reader hears it once.
 */
export function SavedMark(props: { show: boolean; announce?: boolean }): JSX.Element {
  const mark = props.show ? (
    <>
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="saved-check shrink-0"
      >
        <path d="M3 8.5l3.2 3.2L13 4.8" pathLength={1} />
      </svg>
      Saved
    </>
  ) : null;
  return props.announce === true ? (
    <span
      role="status"
      data-saved-mark=""
      className="inline-flex items-center gap-1 text-xs text-success-text"
    >
      {mark}
    </span>
  ) : (
    <span
      aria-hidden="true"
      data-saved-mark=""
      className="inline-flex items-center gap-1 text-xs text-success-text"
    >
      {mark}
    </span>
  );
}
