import { useId, type JSX } from 'react';
import { ApiError, type ApiClient } from '../../api/api-fetch.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import {
  Blocked,
  ImpactLists,
  refusal as recoveryRefusal,
} from '../../components/recover-button.js';
import { useDemoRecoveryPlan, useRecoverDemoRun } from './use-trial.js';

/** The trial's limits, in a visitor's words (REQ-585): the api answers these for a new child only. */
function limited(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 429)
    return 'You have reached the trial limit of runs for now, and a recovery counts as one. Try again in an hour.';
  if (error.status === 503) return 'The demo is busy right now. Try again in a minute.';
  if (error.status === 409 && error.code !== null) return recoveryRefusal(error.code);
  return null;
}

/**
 * Recover one of the visitor's failed runs (REQ-585 part five): the same plan the console's
 * Recover dialog shows, read when the run is shown failed. Recover stays off unless the plan is
 * eligible with nothing blocked; a recovered run opens in place of this one.
 */
export function TrialRecover(props: {
  client: ApiClient;
  runId: string;
  onOpen: (runId: string) => void;
}): JSX.Element {
  const { client, runId } = props;
  const headingId = useId();
  const plan = useDemoRecoveryPlan(client, runId, true);
  const recover = useRecoverDemoRun(client, runId);
  const blocked = plan.data?.outcome === 'ineligible' ? (plan.data.impact?.blocked ?? []) : [];
  const canRecover =
    plan.data?.outcome === 'eligible' && (plan.data.impact?.blocked.length ?? 0) === 0;
  const refused = limited(recover.error);
  const existing = plan.data?.outcome === 'existing_child' ? plan.data.run_id : null;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <h3 id={headingId}>Recover this run</h3>
      {plan.isPending && <p role="status">Loading the recovery plan…</p>}
      {plan.isError && <ErrorBanner error={plan.error} onRetry={() => void plan.refetch()} />}
      {existing !== null && (
        <div>
          <p>This run was already recovered.</p>
          <Button
            variant="secondary"
            onClick={() => {
              props.onOpen(existing);
            }}
          >
            Open the recovered run
          </Button>
        </div>
      )}
      {plan.data?.outcome === 'ineligible' &&
        (blocked.length > 0 ? (
          <Blocked steps={blocked} />
        ) : (
          <p role="alert">{recoveryRefusal(plan.data.reason)}</p>
        ))}
      {plan.data?.outcome === 'eligible' && (
        <p>
          A new run starts at {plan.data.restart.node_id} and carries the{' '}
          {String(plan.data.carried_step_count)} steps that already succeeded, so nothing they sent
          is sent again.
        </p>
      )}
      {plan.data !== undefined && plan.data.outcome !== 'existing_child' && plan.data.impact && (
        <ImpactLists impact={plan.data.impact} />
      )}
      {canRecover && (
        <div>
          <Button
            aria-disabled={recover.isPending}
            onClick={() => {
              if (recover.isPending) return;
              recover.mutate(undefined, {
                onSuccess: (child) => {
                  props.onOpen(child.run_id);
                },
              });
            }}
          >
            {recover.isPending ? 'Recovering…' : 'Recover'}
          </Button>
        </div>
      )}
      {refused !== null ? (
        <p role="alert">{refused}</p>
      ) : (
        recover.isError && <ErrorBanner error={recover.error} />
      )}
    </section>
  );
}
