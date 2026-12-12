import type { JSX, RefObject } from 'react';
import { hrefFor } from '../app/router.js';
import { useView } from '../app/view.js';

// A boxed notice, so a re-run on a failed run's page isn't lost under its red status (#786).
const PROMINENT =
  'm-0 rounded-control border border-success-solid bg-success-subtle p-3 font-medium';

/**
 * Where a new run is announced: focusable, so the page can move focus to it and its link. A
 * prominent notice in the Simple view links "Open the new run" without the id.
 */
export function RunStarted({
  runId,
  text,
  ref,
  prominent = false,
}: {
  runId: string | null;
  text: string;
  ref: RefObject<HTMLParagraphElement | null>;
  prominent?: boolean;
}): JSX.Element {
  const simple = useView() === 'simple';
  const shown = prominent && runId !== null;
  return (
    <p role="status" ref={ref} tabIndex={-1} className={shown ? PROMINENT : 'm-0 text-sm'}>
      {runId !== null && (
        <>
          {text}{' '}
          <a href={hrefFor({ name: 'run', runId })}>
            {prominent && simple ? 'Open the new run' : `Open run ${runId}`}
          </a>
        </>
      )}
    </p>
  );
}

export const SIDE_EFFECTS =
  'Its steps really run: messages are sent and requests are made, and approval steps wait for a decision.';
