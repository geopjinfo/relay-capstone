import { AlertDialog } from '@base-ui/react/alert-dialog';
import { useEffect, useRef, useState, type JSX, type SyntheticEvent } from 'react';
import type { Approval } from '@relay/contract';
import type { Decision } from '../api/endpoints.js';
import { buttonClass } from './button.js';

/** The api's bound on a decision comment (REQ-214, `MAX_DECISION_COMMENT`); a test holds them equal. */
export const COMMENT_MAX = 1_000;

const COPY: Readonly<Record<Decision, { verb: string; consequence: string }>> = {
  approve: {
    verb: 'Approve',
    consequence: 'The run continues past this gate when a worker picks it up.',
  },
  reject: {
    verb: 'Reject',
    consequence: 'The run stops here and ends as cancelled. A decision can’t be changed.',
  },
};

export interface DecisionRequest {
  approval: Approval;
  decision: Decision;
}

/**
 * The confirm before a decision (REQ-247): names the approval and what happens to its run, and
 * takes an optional comment that the api stores with the decision (REQ-214). The confirm button
 * is primary for approve and destructive for reject. Nothing is sent until it's pressed.
 */
export function DecisionDialog<R extends DecisionRequest>(props: {
  request: R | null;
  onCancel: () => void;
  onConfirm: (request: R, comment: string | undefined) => void;
}): JSX.Element {
  const { request, onCancel, onConfirm } = props;
  const [comment, setComment] = useState('');
  // Confirming moves the page on, and the page places focus itself; Cancel or Escape returns
  // focus to the button that opened the confirm.
  const confirmed = useRef(false);
  useEffect(() => {
    if (request !== null) confirmed.current = false;
  }, [request]);
  const copy = request === null ? null : COPY[request.decision];

  const submit = (e: SyntheticEvent<HTMLFormElement>): void => {
    e.preventDefault();
    if (request === null) return;
    const trimmed = comment.trim();
    confirmed.current = true;
    setComment('');
    onConfirm(request, trimmed === '' ? undefined : trimmed);
  };

  return (
    <AlertDialog.Root
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) {
          setComment('');
          onCancel();
        }
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 bg-black/40" />
        <AlertDialog.Popup
          finalFocus={() => !confirmed.current}
          className="fixed top-1/2 left-1/2 grid w-[28rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 gap-3 rounded-control border border-border-strong bg-surface p-4 text-fg"
        >
          {request !== null && copy !== null && (
            <form onSubmit={submit} className="grid gap-3">
              <AlertDialog.Title className="m-0 text-base">
                {copy.verb} {request.approval.id}?
              </AlertDialog.Title>
              <AlertDialog.Description className="m-0 text-sm text-fg-muted">
                {copy.consequence} Run {request.approval.run_id}, gate {request.approval.node_id}.
              </AlertDialog.Description>
              <label className="grid gap-1 text-sm">
                Comment (optional)
                <textarea
                  value={comment}
                  maxLength={COMMENT_MAX}
                  rows={3}
                  onChange={(e) => {
                    setComment(e.currentTarget.value);
                  }}
                />
              </label>
              <div className="flex justify-end gap-2">
                <AlertDialog.Close className={buttonClass('secondary')}>Cancel</AlertDialog.Close>
                <button
                  type="submit"
                  className={buttonClass(request.decision === 'reject' ? 'destructive' : 'primary')}
                >
                  {copy.verb}
                </button>
              </div>
            </form>
          )}
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
