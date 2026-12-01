import type { JSX, RefObject } from 'react';
import { hrefFor } from '../app/router.js';

/** Where a new run is announced: focusable, so the page can move focus to it and its link. */
export function RunStarted({
  runId,
  text,
  ref,
}: {
  runId: string | null;
  text: string;
  ref: RefObject<HTMLParagraphElement | null>;
}): JSX.Element {
  return (
    <p role="status" ref={ref} tabIndex={-1} className="m-0 text-sm">
      {runId !== null && (
        <>
          {text} <a href={hrefFor({ name: 'run', runId })}>Open run {runId}</a>
        </>
      )}
    </p>
  );
}

export const SIDE_EFFECTS =
  'Its steps really run: messages are sent and requests are made, and approval steps wait for a decision.';
