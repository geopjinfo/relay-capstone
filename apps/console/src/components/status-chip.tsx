import { useState, type JSX } from 'react';
import { useLive } from '../app/live.js';
import { statusLabel } from '../copy/copy.js';
import {
  CircleCheck,
  CircleDot,
  CircleSlash,
  CircleX,
  Clock,
  Hand,
  Hourglass,
  ICON,
  LoaderCircle,
  Pencil,
  RotateCw,
  Send,
  type LucideIcon,
} from './icons.js';

/*
 * The icon for each run, step and workflow status (brand C chip table). The colour comes from
 * `.status-badge[data-status]` in global.css, whose pairs styles.test.ts checks; the icon only
 * repeats what the text says, so it is hidden from assistive tech.
 */
export const STATUS_ICONS: Readonly<Record<string, LucideIcon>> = {
  queued: Clock,
  running: LoaderCircle,
  dispatching: LoaderCircle,
  waiting_approval: Hand,
  waiting: Hourglass,
  retry_wait: RotateCw,
  succeeded: CircleCheck,
  failed: CircleX,
  cancelled: CircleSlash,
  draft: Pencil,
  published: Send,
};

/** A run status's colour as a fill, for a swatch beside its name (the chip's ink colour). */
export const STATUS_SWATCH: Readonly<Record<string, string>> = {
  queued: 'bg-status-queued-fg',
  running: 'bg-status-running-fg',
  waiting_approval: 'bg-status-waiting-approval-fg',
  succeeded: 'bg-status-succeeded-fg',
  failed: 'bg-status-failed-fg',
  cancelled: 'bg-status-cancelled-fg',
};

const SPINS = new Set(['running', 'dispatching']);

/** Status as text first, with its icon and chip colour repeating it (REQ-041, REQ-242). */
export function StatusChip(props: {
  status: string;
  /**
   * Show the brand label ("Waiting for approval", REQ-307) instead of the api value. The v1
   * token pages keep the api value, which the graded tests read (REQ-028 to REQ-031).
   */
  labelled?: boolean;
}): JSX.Element {
  const { status } = props;
  // Paused live updates stop the running indicator too (WCAG 2.2.2, REQ-352).
  const paused = useLive()?.paused === true;
  const turns = SPINS.has(status) && !paused;
  const label = props.labelled === true ? statusLabel(status) : status;
  const Icon = STATUS_ICONS[status] ?? CircleDot;
  // A status that changes after the chip first drew fades its icon and words in (D-2279); the
  // first draw doesn't, so a list never fades every chip on load.
  const [shown, setShown] = useState(status);
  const [changed, setChanged] = useState(false);
  if (shown !== status) {
    setShown(status);
    setChanged(true);
  }
  return (
    <span
      className="status-badge inline-flex max-w-full items-center gap-1 max-md:wrap-anywhere"
      data-status={status}
      // A brand label is words, set in the table's sans; an api value stays mono like other ids.
      data-labelled={props.labelled === true ? '' : undefined}
    >
      <span
        key={status}
        data-chip-content=""
        className={`inline-flex min-w-0 items-center gap-1${changed ? ' chip-swap' : ''}`}
      >
        {turns ? (
          <>
            {/* Turns in eight steps, like the brand's plotter; still under reduced motion. */}
            <Icon {...ICON} className="animate-[spin_1.6s_steps(8)_infinite] motion-cut:hidden" />
            <CircleDot {...ICON} className="hidden motion-cut:inline" />
          </>
        ) : (
          <Icon {...ICON} />
        )}
        {label}
      </span>
    </span>
  );
}
