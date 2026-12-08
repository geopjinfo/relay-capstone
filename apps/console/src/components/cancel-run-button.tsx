import { lazy, Suspense, useEffect, useRef, useState, type JSX } from 'react';
import type { Run } from '@relay/contract';
import { isTerminal } from '../hooks/polling.js';
import { useCancelRun, type CancelOutcome } from '../hooks/use-cancel-run.js';
import type { ConfirmCopy } from './confirm-dialog.js';
import { buttonClass } from './button.js';
import { ErrorBanner } from './error-banner.js';

// Only a signed-in session confirms, so a token tab never loads the dialog (REQ-244 budget).
const ConfirmDialog = lazy(async () => {
  const m = await import('./confirm-dialog.js');
  return { default: m.ConfirmDialog };
});

function confirmCopy(runId: string): ConfirmCopy {
  return {
    title: `Cancel run ${runId}?`,
    description:
      'The run stops at its next checkpoint and ends as cancelled. A step already sending ' +
      'finishes first, and what it sent stays sent. A cancelled run can’t be resumed; Re-run ' +
      'starts a new one.',
    confirm: 'Cancel run',
    dismiss: 'Keep running',
    destructive: true,
  };
}

function note(outcome: CancelOutcome | null, run: Run): string | null {
  // The api's answer decides the note, so a failed follow-up refetch can't hide it (REQ-035).
  if (outcome?.kind === 'cancelled') return 'The run was cancelled.';
  if (outcome?.kind === 'already_finished') return 'The run had already finished.';
  if (isTerminal(run.status)) return null;
  // A 202, or a cancel someone else asked for: a worker ends the run at its next checkpoint.
  if (outcome?.kind === 'requested' || run.cancel_requested_at !== null) {
    return 'Cancel requested. The run stops at its next checkpoint.';
  }
  return null;
}

/**
 * Shown only while the run can still be cancelled (REQ-035). With `confirm`, a signed-in
 * session's click opens a confirm naming what happens to the run first (REQ-362); a token tab
 * keeps v1's one click.
 */
export function CancelRunButton(props: { run: Run; confirm?: boolean }): JSX.Element {
  const { run } = props;
  const [outcome, setOutcome] = useState<CancelOutcome | null>(null);
  const [asking, setAsking] = useState(false);
  const cancel = useCancelRun(run.run_id, setOutcome);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const message = note(outcome, run);
  const done = outcome !== null && outcome.kind !== 'failed';
  const showButton =
    !isTerminal(run.status) &&
    outcome?.kind !== 'cancelled' &&
    outcome?.kind !== 'already_finished';

  // A disabled or removed button drops focus; put it back where the user can carry on (REQ-041).
  // Set on click, not from watching isPending, since a fast answer can settle in one render.
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (!restoreFocus.current || cancel.isPending || outcome === null) return;
    restoreFocus.current = false;
    const active = document.activeElement;
    const button = buttonRef.current;
    const lost =
      active === null || active === document.body || (active === button && button.disabled);
    if (lost) (outcome.kind === 'failed' ? button : statusRef.current)?.focus();
  }, [cancel.isPending, outcome]);

  return (
    <div>
      {showButton && (
        <button
          ref={buttonRef}
          type="button"
          // Cancelling can't be undone, so a session sees the danger style (#662); a token tab
          // keeps v1's bare button.
          className={props.confirm === true ? buttonClass('destructive') : undefined}
          // Disabled in flight and once a cancel is pending, so one click sends one request.
          disabled={cancel.isPending || done || run.cancel_requested_at !== null}
          onClick={() => {
            if (props.confirm === true) {
              setAsking(true);
              return;
            }
            restoreFocus.current = true;
            cancel.mutate();
          }}
        >
          {cancel.isPending ? 'Cancelling...' : 'Cancel run'}
        </button>
      )}
      {/* A poll that ends the run or shows someone else's cancel closes the confirm. */}
      {asking && showButton && run.cancel_requested_at === null && (
        <Suspense fallback={null}>
          <ConfirmDialog
            copy={confirmCopy(run.run_id)}
            onCancel={() => {
              setAsking(false);
              (buttonRef.current ?? statusRef.current)?.focus();
            }}
            onConfirm={() => {
              setAsking(false);
              restoreFocus.current = true;
              cancel.mutate();
            }}
          />
        </Suspense>
      )}
      <p role="status" ref={statusRef} tabIndex={-1}>
        {message}
      </p>
      {outcome?.kind === 'failed' && !isTerminal(run.status) && (
        <ErrorBanner error={outcome.error} />
      )}
    </div>
  );
}
