import { useState, type JSX } from 'react';
import type { Run } from '@relay/contract';
import { isTerminal } from '../hooks/polling.js';
import { useCancelRun, type CancelOutcome } from '../hooks/use-cancel-run.js';
import { ErrorBanner } from './error-banner.js';

function note(outcome: CancelOutcome | null, run: Run): string | null {
  if (outcome?.kind === 'already_finished') return 'The run had already finished.';
  if (isTerminal(run.status)) return outcome === null ? null : `The run is ${run.status}.`;
  // A 202, or a cancel someone else asked for: a worker ends the run at its next checkpoint.
  if (outcome?.kind === 'requested' || run.cancel_requested_at !== null) {
    return 'Cancel requested. The run stops at its next checkpoint.';
  }
  return null;
}

/** Shown only while the run can still be cancelled (REQ-035). */
export function CancelRunButton(props: { run: Run }): JSX.Element | null {
  const { run } = props;
  const [outcome, setOutcome] = useState<CancelOutcome | null>(null);
  const cancel = useCancelRun(run.run_id, setOutcome);
  const message = note(outcome, run);
  return (
    <div>
      {!isTerminal(run.status) && (
        <button
          type="button"
          // Disabled while in flight, and once a cancel is pending, so one click sends one request.
          disabled={cancel.isPending || run.cancel_requested_at !== null}
          onClick={() => {
            cancel.mutate();
          }}
        >
          {cancel.isPending ? 'Cancelling...' : 'Cancel run'}
        </button>
      )}
      <p role="status">{message}</p>
      {outcome?.kind === 'failed' && <ErrorBanner error={outcome.error} />}
    </div>
  );
}
