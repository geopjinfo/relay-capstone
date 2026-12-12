import type { JSX, RefObject } from 'react';
import { hrefFor } from '../app/router.js';
import { useView } from '../app/view.js';
import { CircleCheck, ICON } from './icons.js';

// A callout, so a re-run on a failed run's page isn't lost under its red status (#786), drawn
// like the run page's other callouts (REQ-303, D-2162): the tone on the leading rule only.
const PROMINENT =
  'm-0 flex items-start gap-3 rounded-control border border-border border-l-2 border-l-success-solid bg-success-subtle px-3.5 py-3 text-sm font-medium';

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
      {shown && <CircleCheck {...ICON} size={16} className="mt-0.5 shrink-0 text-success-text" />}
      {runId !== null && (
        <span>
          {text}{' '}
          <a href={hrefFor({ name: 'run', runId })}>
            {prominent && simple ? 'Open the new run' : `Open run ${runId}`}
          </a>
        </span>
      )}
    </p>
  );
}

export const SIDE_EFFECTS =
  'Its steps really run: messages are sent and requests are made, and approval steps wait for a decision.';
