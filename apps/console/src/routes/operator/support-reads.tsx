import type { SupportRunDetail, SupportRunList, SupportWorkflowList } from '@relay/contract';
import { Link } from '@tanstack/react-router';
import type { JSX } from 'react';
import { Button } from '../../components/button.js';
import { EmptyState } from '../../components/empty-state.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { StatusChip } from '../../components/status-chip.js';
import { Time } from '../../components/time.js';
import { useSupportReads, useSupportRun } from '../../hooks/use-operator.js';

/** The run whose steps are open, from the address. */
export interface OpenRun {
  workspace: string;
  id: string;
}

const NO_GRANT = (
  <EmptyState title="No active support access">
    <p>
      This organization hasn&apos;t granted support access, or its grant has ended or been revoked.
      An owner or admin grants it from Admin &gt; Access &gt; Support access.
    </p>
  </EmptyState>
);

type Failure = SupportRunList['runs'][number]['error'];

function FailureText(props: { error: Failure }): JSX.Element {
  if (props.error === null) return <span className="text-fg-muted">None</span>;
  return (
    <span className="grid gap-1">
      <code>{props.error.code}</code>
      <span className="text-sm">{props.error.message}</span>
    </span>
  );
}

function Workflows(props: { list: SupportWorkflowList }): JSX.Element {
  if (props.list.workflows.length === 0)
    return (
      <EmptyState title="No workflows">
        <p>None of the org&apos;s workspaces has a workflow yet.</p>
      </EmptyState>
    );
  return (
    <div className="table-scroll" role="region" aria-label="Workflows" tabIndex={0}>
      <table className="w-full border-collapse text-left">
        <thead>
          <tr>
            <th scope="col">Workflow</th>
            <th scope="col">Workspace</th>
            <th scope="col">Status</th>
            <th scope="col">Published version</th>
            <th scope="col">Updated</th>
          </tr>
        </thead>
        <tbody>
          {props.list.workflows.map((wf) => (
            <tr key={`${wf.workspace_id}/${wf.id}`} className="border-t border-border">
              <th scope="row" className="py-1 pr-3 font-normal">
                <span className="block">{wf.name}</span>
                <span className="block font-mono text-sm text-fg-muted">{wf.id}</span>
              </th>
              <td className="py-1 pr-3 font-mono text-sm">{wf.workspace_id}</td>
              <td className="py-1 pr-3">
                <StatusChip status={wf.status} labelled />
              </td>
              <td className="py-1 pr-3">{wf.published_version ?? 'None'}</td>
              <td className="py-1">
                <Time value={wf.updated_at} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Runs(props: { orgId: string; list: SupportRunList }): JSX.Element {
  if (props.list.runs.length === 0)
    return (
      <EmptyState title="No runs">
        <p>None of the org&apos;s workspaces has run anything yet.</p>
      </EmptyState>
    );
  return (
    <div className="table-scroll" role="region" aria-label="Recent runs" tabIndex={0}>
      <table className="w-full border-collapse text-left">
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">Workflow</th>
            <th scope="col">Status</th>
            <th scope="col">Trigger</th>
            <th scope="col">Error</th>
            <th scope="col">Created</th>
          </tr>
        </thead>
        <tbody>
          {props.list.runs.map((run) => (
            <tr key={`${run.workspace_id}/${run.id}`} className="border-t border-border align-top">
              <th scope="row" className="py-1 pr-3 font-normal">
                <Link
                  to="/operator/orgs/$orgId"
                  params={{ orgId: props.orgId }}
                  search={{ ws: run.workspace_id, run: run.id }}
                  resetScroll={false}
                  className="font-mono text-sm"
                >
                  {run.id}
                </Link>
                <span className="block font-mono text-sm text-fg-muted">{run.workspace_id}</span>
              </th>
              <td className="py-1 pr-3">{run.workflow_name}</td>
              <td className="py-1 pr-3">
                <StatusChip status={run.status} labelled />
              </td>
              <td className="py-1 pr-3">{run.trigger_type}</td>
              <td className="py-1 pr-3">
                <FailureText error={run.error} />
              </td>
              <td className="py-1">
                <Time value={run.created_at} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Steps(props: { detail: SupportRunDetail }): JSX.Element {
  const { run, steps } = props.detail;
  return (
    <section aria-labelledby="operator-run-title" className="grid gap-2">
      <h3 id="operator-run-title" className="m-0 text-base">
        Steps of run <span className="font-mono">{run.id}</span>
      </h3>
      <p className="m-0 text-sm">
        {run.workflow_name}, <StatusChip status={run.status} labelled />, started{' '}
        <Time value={run.started_at} />, finished <Time value={run.finished_at} />.
      </p>
      {steps.length === 0 ? (
        <EmptyState title="No steps">
          <p>The run hasn&apos;t started a step.</p>
        </EmptyState>
      ) : (
        <div className="table-scroll" role="region" aria-label="Run steps" tabIndex={0}>
          <table className="w-full border-collapse text-left">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Node</th>
                <th scope="col">Type</th>
                <th scope="col">Status</th>
                <th scope="col">Attempt</th>
                <th scope="col">Error</th>
                <th scope="col">Started</th>
                <th scope="col">Finished</th>
              </tr>
            </thead>
            <tbody>
              {steps.map((step) => (
                <tr
                  key={`${String(step.step_seq)}/${String(step.attempt)}`}
                  className="border-t border-border align-top"
                >
                  <td className="py-1 pr-3">{step.step_seq}</td>
                  <th scope="row" className="py-1 pr-3 font-mono text-sm font-normal">
                    {step.node_id}
                  </th>
                  <td className="py-1 pr-3 font-mono text-sm">{step.node_type}</td>
                  <td className="py-1 pr-3">
                    <StatusChip status={step.status} labelled />
                  </td>
                  <td className="py-1 pr-3">{step.attempt}</td>
                  <td className="py-1 pr-3">
                    <FailureText error={step.error} />
                  </td>
                  <td className="py-1 pr-3">
                    <Time value={step.started_at} />
                  </td>
                  <td className="py-1">
                    <Time value={step.finished_at} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function OpenRunSteps(props: { orgId: string; open: OpenRun }): JSX.Element {
  const detail = useSupportRun(props.orgId, props.open);
  if (detail.isPending) return <Loading />;
  if (detail.isError)
    return <ErrorBanner error={detail.error} onRetry={() => void detail.refetch()} />;
  if (detail.data === null)
    return (
      <p role="status" className="m-0">
        That run isn&apos;t in this organization, or support access has ended.
      </p>
    );
  return <Steps detail={detail.data} />;
}

/**
 * What support access lets the operator read (REQ-781): metadata of the org's workflows, its
 * newest runs per workspace and one run's steps. The api answers 404 without an active grant.
 */
export function SupportSection(props: { orgId: string; run: OpenRun | null }): JSX.Element {
  const { workflows, runs } = useSupportReads(props.orgId);
  const run = useSupportRun(props.orgId, props.run);
  const fetching = workflows.isFetching || runs.isFetching || run.isFetching;
  // Only on this press: each read is audited again, so nothing re-reads in the background.
  const readAgain = (): void => {
    void workflows.refetch();
    void runs.refetch();
    if (props.run !== null) void run.refetch();
  };
  let body: JSX.Element;
  if (workflows.isPending || runs.isPending) body = <Loading />;
  else if (workflows.isError)
    body = <ErrorBanner error={workflows.error} onRetry={() => void workflows.refetch()} />;
  else if (runs.isError)
    body = <ErrorBanner error={runs.error} onRetry={() => void runs.refetch()} />;
  else if (workflows.data === null || runs.data === null) body = NO_GRANT;
  else
    body = (
      <>
        <p className="m-0" role="status">
          Support access until <Time value={runs.data.expires_at} />. Metadata only; each read is
          recorded in the org&apos;s audit log.
        </p>
        <h3 className="m-0 text-base">Workflows</h3>
        <Workflows list={workflows.data} />
        <h3 className="m-0 text-base">Recent runs</h3>
        <Runs orgId={props.orgId} list={runs.data} />
        {props.run !== null && <OpenRunSteps orgId={props.orgId} open={props.run} />}
      </>
    );
  return (
    <section aria-labelledby="operator-support-title" className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="operator-support-title" className="m-0 text-base">
          Support access
        </h2>
        {!workflows.isPending && !runs.isPending && (
          <Button variant="secondary" disabled={fetching} onClick={readAgain}>
            Read again
          </Button>
        )}
      </div>
      {body}
    </section>
  );
}
