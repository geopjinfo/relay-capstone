import { useRef, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RecoveryChild, RecoveryImpact, RecoveryPreview, Run } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { hrefFor } from '../app/router.js';
import { queryKeys } from '../hooks/query-keys.js';
import { useFocusRequest } from '../hooks/use-focus-request.js';
import { Button } from './button.js';
import { ErrorBanner } from './error-banner.js';
import { FormDialog } from './form-dialog.js';
import { RunStarted } from './run-started.js';

type ImpactStep = RecoveryImpact['carried'][number];

// Kept out of query-keys.ts and endpoints.ts so the first load doesn't carry recovery code.
const planKey = (runId: string) => ['runs', 'recovery-plan', runId] as const;

const WITHIN_RUN: Readonly<Record<NonNullable<ImpactStep['badge']>['support'], string>> = {
  honoured: 'within one run, sent once',
  not_honoured: 'within one run, may repeat',
  unknown: 'within one run, not known',
};

const CHECK_BEFORE_SEND =
  'https://github.com/geopjinfo/relay-capstone/blob/main/docs/integrations.md#6-re-run-without-repeating-a-send';

/** Why recovery is refused, in words; an api code this console doesn't know is shown as sent. */
const REFUSALS: Readonly<Record<string, string>> = {
  run_not_failed: 'Only a failed run can be recovered.',
  invalid_boundary: 'The run did not stop at a single failed step, so there is no safe restart.',
  missing_workflow_version: 'The run has no recorded workflow version.',
  missing_secret_pin: 'A secret the run used was not pinned, so the new run could not use it.',
  missing_connection_pin: 'A connection the run used was not pinned.',
  missing_approval_message: 'The approval to ask again has no recorded prompt.',
  fresh_approval_required:
    'The failed step needs an approval first, and no earlier approval can be asked again.',
  step_cap: 'The new run would have no steps left under its step cap.',
  source_job_active: 'The run is still being worked on. Try again once it settles.',
  workflow_not_published: 'The workflow is not published.',
  worker_step_ceiling_unverified:
    'No running worker has announced it can run the recovered run yet. Try again shortly.',
  queue_full: 'Too many runs are waiting for a worker. Try again shortly.',
  recovery_child_purged: 'This run was recovered before, and that run has since been deleted.',
};

const refusal = (reason: string): string => REFUSALS[reason] ?? `Recovery is refused (${reason}).`;

async function getPlan(
  client: ReturnType<typeof useApi>['client'],
  runId: string,
  signal: AbortSignal,
): Promise<RecoveryPreview> {
  return (
    await client.request<RecoveryPreview>(`/runs/${encodeURIComponent(runId)}/recover`, {
      signal,
    })
  ).body;
}

function Badge({ badge }: { badge: ImpactStep['badge'] }): JSX.Element | null {
  if (badge === null) return null;
  return <span data-idempotency={badge.support}>{` (${WITHIN_RUN[badge.support]})`}</span>;
}

function StepList(props: {
  label: string;
  entries: readonly (ImpactStep & { action?: string })[];
  suffix?: string;
}): JSX.Element {
  return (
    <div>
      <p className="m-0 font-medium">{props.label}</p>
      <ul aria-label={props.label} className="m-0 list-inside list-disc">
        {props.entries.length === 0 && <li>None</li>}
        {props.entries.map((e) => (
          <li key={e.step_seq}>
            {e.node_id} (step {String(e.step_seq)}){props.suffix ?? ''}
            <Badge badge={e.badge} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function ImpactLists({ impact }: { impact: RecoveryImpact }): JSX.Element {
  return (
    <section className="grid gap-2 text-sm" aria-label="Recovery impact preview">
      <StepList label="Carried, won't run" entries={impact.carried} suffix=": already sent" />
      <StepList label="Runs again" entries={impact.runs_again} suffix=": new key" />
      <StepList
        label="Gates asked again"
        entries={impact.gates_asked_again.map((g) => ({ ...g, badge: null }))}
      />
      <StepList
        label="Blocked"
        entries={impact.blocked}
        suffix=": may have sent, and a new key would send it again"
      />
    </section>
  );
}

function Blocked({ steps }: { steps: RecoveryImpact['blocked'] }): JSX.Element {
  const names = steps.map((s) => `${s.node_id} (step ${String(s.step_seq)})`).join(', ');
  return (
    <div role="alert" className="grid gap-1 text-sm">
      <p className="m-0 font-medium">Recovery is blocked.</p>
      <p className="m-0">
        {names} may have sent before the run failed, and no result was recorded. A recovered run
        uses new keys, so even a target that dedupes would see the send as new.
      </p>
      <p className="m-0">
        To resolve it, check the target for that send. If it landed, finish the remaining work by
        hand. If it did not, start a new run. To stop this happening again, have the workflow{' '}
        <a href={CHECK_BEFORE_SEND} target="_blank" rel="noreferrer">
          check before it sends (opens in a new tab)
        </a>
        .
      </p>
    </div>
  );
}

function PlanBody({ plan }: { plan: RecoveryPreview }): JSX.Element {
  if (plan.outcome === 'existing_child') {
    return (
      <p className="m-0 text-sm">
        This run was already recovered.{' '}
        <a href={hrefFor({ name: 'run', runId: plan.run_id })}>Open run {plan.run_id}</a>
      </p>
    );
  }
  if (plan.outcome === 'ineligible') {
    return (
      <div className="grid gap-2">
        {plan.impact !== undefined && plan.impact.blocked.length > 0 ? (
          <Blocked steps={plan.impact.blocked} />
        ) : (
          <p role="alert" className="m-0 text-sm">
            {refusal(plan.reason)}
          </p>
        )}
        {plan.impact !== undefined && <ImpactLists impact={plan.impact} />}
      </div>
    );
  }
  return (
    <div className="grid gap-2">
      <p className="m-0 text-sm">
        Restarts at {plan.restart.node_id} (step {String(plan.restart.step_seq)}) with{' '}
        {String(plan.carried_step_count)} steps carried and {String(plan.remaining_steps)} steps
        left under the cap.
      </p>
      {plan.impact !== undefined && <ImpactLists impact={plan.impact} />}
    </div>
  );
}

/**
 * Recover a failed run (REQ-581, REQ-582): the plan is read when the dialog opens, and Recover
 * stays off unless the plan is eligible with nothing blocked. A send that may have landed is
 * never acknowledged away here (D-1267).
 */
export function RecoverButton(props: { run: Run }): JSX.Element {
  const { run } = props;
  const { client } = useApi();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [child, setChild] = useState<string | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const plan = useQuery({
    queryKey: planKey(run.run_id),
    queryFn: ({ signal }) => getPlan(client, run.run_id, signal),
    enabled: open,
    subscribed: open,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const recover = useMutation({
    mutationFn: async () =>
      (
        await client.request<RecoveryChild>(`/runs/${encodeURIComponent(run.run_id)}/recover`, {
          method: 'POST',
          body: { confirm: true },
        })
      ).body,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs() });
    },
  });
  const focus = useFocusRequest(!recover.isPending);
  const settled = plan.fetchStatus === 'idle';
  const ready = settled && plan.isSuccess;
  const canRecover =
    ready &&
    plan.data.outcome === 'eligible' &&
    (plan.data.impact === undefined || plan.data.impact.blocked.length === 0);

  return (
    <>
      <Button
        ref={button}
        variant="secondary"
        disabled={recover.isPending}
        onClick={() => {
          setSubmitted(false);
          setOpen(true);
        }}
      >
        {recover.isPending ? 'Recovering...' : 'Recover'}
      </Button>
      <RunStarted runId={child} text="Recovery queued." ref={status} />
      {recover.isError && <ErrorBanner error={recover.error} />}
      <FormDialog
        open={open}
        returnFocus={!submitted}
        title={`Recover ${run.run_id}?`}
        description="Starts a new run that carries the steps that succeeded and restarts at the failed step."
        submit="Recover"
        submitDisabled={!canRecover}
        onCancel={() => {
          setOpen(false);
        }}
        onSubmit={() => {
          if (!canRecover) return;
          setSubmitted(true);
          setOpen(false);
          setChild(null);
          recover.mutate(undefined, {
            onSuccess: (res) => {
              setChild(res.run_id);
              focus(status);
            },
            onError: () => {
              focus(button);
            },
          });
        }}
      >
        {!settled && <p role="status">Loading recovery plan…</p>}
        {settled && plan.isError && <ErrorBanner error={plan.error} />}
        {ready && <PlanBody plan={plan.data} />}
      </FormDialog>
    </>
  );
}
