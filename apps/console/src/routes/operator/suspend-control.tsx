import type { OperatorOrg } from '@relay/contract';
import { useId, useState, type JSX } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { hrefFor } from '../../app/router.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { FormDialog } from '../../components/form-dialog.js';
import { useToast } from '../../components/toaster.js';
import { useOperatorChange } from '../../hooks/use-operator.js';

/** The contract's bound on a suspension reason (OperatorSuspendRequest), after trimming. */
export const REASON_MAX = 500;

/** Why a typed reason can't be sent yet, or null when it can. */
export function reasonProblem(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed === '') return 'Say why, for the audit log and the org’s admins.';
  if (trimmed.length > REASON_MAX) return `Keep it to ${String(REASON_MAX)} characters.`;
  return null;
}

/** The operator's message when a page's read is refused (REQ-780): not an operator, or no TOTP. */
export function operatorRefusal(error: unknown, notFound: string): JSX.Element | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 404) return <p>{notFound}</p>;
  if (error.status === 403)
    return (
      <p>
        Platform operators need two-step sign-in. Turn it on from your{' '}
        <a href={hrefFor({ name: 'settings', page: 'account' })}>Account</a> page, then come back.
      </p>
    );
  return null;
}

/**
 * Suspend with a reason, or unsuspend, both asked first (REQ-780). A suspended org's triggers,
 * webhooks and schedules are refused until it's unsuspended.
 */
export function SuspendControl(props: { org: OperatorOrg }): JSX.Element {
  const { org } = props;
  const change = useOperatorChange(org.id);
  const toast = useToast();
  const reasonId = useId();
  const [asking, setAsking] = useState<'suspend' | 'unsuspend' | null>(null);
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const problem = reasonProblem(reason);
  const shown = tried ? problem : null;

  // Both questions keep their refusal inside, so backing out drops it with the dialog.
  const close = (): void => {
    change.reset();
    setAsking(null);
    setReason('');
    setTried(false);
  };

  return (
    <div className="grid gap-2">
      {org.suspended ? (
        <Button
          variant="secondary"
          disabled={change.isPending}
          onClick={() => {
            change.reset();
            setAsking('unsuspend');
          }}
        >
          Unsuspend<span className="sr-only"> {org.name}</span>
        </Button>
      ) : (
        <Button
          variant="secondary"
          className="text-danger-text"
          disabled={change.isPending}
          onClick={() => {
            change.reset();
            setAsking('suspend');
          }}
        >
          Suspend<span className="sr-only"> {org.name}</span>
        </Button>
      )}
      <FormDialog
        open={asking === 'suspend'}
        title={`Suspend ${org.name}?`}
        description="Its manual triggers, webhooks, schedules and re-runs are refused until you unsuspend it. Runs already going finish. The reason is recorded in its audit log."
        submit="Suspend organization"
        submitDisabled={change.isPending}
        returnFocus
        onCancel={close}
        onSubmit={() => {
          setTried(true);
          if (problem !== null) {
            document.getElementById(reasonId)?.focus();
            return;
          }
          change.mutate(
            { kind: 'suspend', reason: reason.trim() },
            {
              onSuccess: () => {
                close();
                toast({ title: `${org.name} suspended.`, tone: 'success' });
              },
            },
          );
        }}
      >
        <div className="grid gap-1 text-sm">
          <label htmlFor={reasonId}>Reason</label>
          <textarea
            id={reasonId}
            rows={3}
            value={reason}
            aria-invalid={shown !== null}
            aria-describedby={shown === null ? undefined : `${reasonId}-error`}
            onChange={(e) => {
              setReason(e.currentTarget.value);
            }}
          />
          {shown !== null && (
            <p id={`${reasonId}-error`} className="m-0 text-danger-text">
              {shown}
            </p>
          )}
        </div>
        {change.error !== null && <ErrorBanner error={change.error} />}
      </FormDialog>
      <FormDialog
        open={asking === 'unsuspend'}
        title={`Unsuspend ${org.name}?`}
        description="Its triggers, webhooks and schedules start runs again at once."
        submit="Unsuspend organization"
        submitDisabled={change.isPending}
        returnFocus
        onCancel={close}
        onSubmit={() => {
          // Closed only once the api agrees, so a refusal stays beside the question.
          change.mutate(
            { kind: 'unsuspend' },
            {
              onSuccess: () => {
                close();
                toast({ title: `${org.name} unsuspended.`, tone: 'success' });
              },
            },
          );
        }}
      >
        {change.error !== null && <ErrorBanner error={change.error} />}
      </FormDialog>
    </div>
  );
}
