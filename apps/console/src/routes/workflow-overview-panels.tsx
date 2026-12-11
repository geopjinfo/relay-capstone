import type { JSX } from 'react';
import type { Workflow } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { curlExample } from '../app/curl-example.js';
import { CopyButton } from '../components/copy-button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Panel, PANEL_PAD } from '../components/panel.js';
import { RelativeTime } from '../components/relative-time.js';
import { StatusChip } from '../components/status-chip.js';
import { formatDuration } from '../components/time.js';
import { RECENT_RUNS_LIMIT, useWorkflowRecentRuns } from '../hooks/use-overview.js';

const RECENT_ROWS = RECENT_RUNS_LIMIT;

/** The workflow's newest runs, as the app preview's workflow overview lists them (D-2357). */
export function WorkflowRecentRuns(props: { workflowId: string }): JSX.Element {
  const recent = useWorkflowRecentRuns(props.workflowId);
  const rows = recent.data?.runs.slice(0, RECENT_ROWS) ?? [];
  return (
    <Panel
      titleId="workflow-recent-title"
      title="Recent runs"
      flush
      actions={
        <a href={hrefFor({ name: 'runs', workflowId: props.workflowId })} className="text-sm">
          All runs of this workflow
        </a>
      }
    >
      {recent.isPending && (
        <div className={PANEL_PAD}>
          <Loading />
        </div>
      )}
      {recent.error !== null && (
        <div className={PANEL_PAD}>
          <ErrorBanner error={recent.error} />
          {rows.length > 0 && (
            <p className="m-0 mt-2 text-sm text-fg-muted">
              The list below is from the last read that worked.
            </p>
          )}
        </div>
      )}
      {recent.isSuccess && rows.length === 0 && (
        <div className={PANEL_PAD}>
          <EmptyState title="No runs yet">
            Start one from the trigger beside this list, or from the builder&apos;s test run.
          </EmptyState>
        </div>
      )}
      {rows.length > 0 && (
        // A named scroll region, so a narrow screen scrolls the table, not the page (WCAG 1.4.10).
        <div role="region" aria-label="Recent runs table" tabIndex={0} className="table-scroll">
          <table className="w-full">
            <caption className="sr-only">The newest runs of this workflow</caption>
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">Run</th>
                <th scope="col">Started</th>
                <th scope="col">Duration</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((run) => (
                <tr key={run.run_id}>
                  <td>
                    <StatusChip status={run.status} labelled />
                  </td>
                  <td>
                    <a
                      href={hrefFor({ name: 'run', runId: run.run_id })}
                      className="inline-block max-w-[13ch] truncate align-bottom font-mono"
                      title={run.run_id}
                    >
                      {run.run_id}
                    </a>
                  </td>
                  <td className="whitespace-nowrap">
                    <RelativeTime
                      value={run.started_at}
                      now={recent.dataUpdatedAt}
                      empty="not started"
                    />
                  </td>
                  <td className="font-mono whitespace-nowrap">
                    {run.duration_ms === null ? 'not finished' : formatDuration(run.duration_ms)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

/**
 * How runs start, as the app preview's Trigger panel shows it (D-2357): the webhook's URL and
 * header, or the trigger API call, with a request to copy. The secret never shows here; the
 * request reads it from `$RELAY_SECRET`, and the builder's trigger setup is where it is set.
 */
export function WorkflowTrigger(props: { workflow: Workflow; origin?: string }): JSX.Element {
  const { workflow } = props;
  const { trigger } = workflow.definition;
  // The console always talks to the api on its own origin (same-origin credentials), so this is the api's origin.
  const origin = props.origin ?? window.location.origin;
  const kind = trigger.type === 'webhook' ? 'webhook' : 'manual';
  const url = `${origin}/hooks/${encodeURIComponent(workflow.id)}`;
  // An empty input: the workflow's own fields go in where the example leaves `{}`.
  const example = curlExample({ origin, workflowId: workflow.id, kind, input: {}, secret: null });
  return (
    <Panel
      titleId="workflow-trigger-title"
      title="Trigger"
      actions={
        <span className="rounded-control bg-subtle px-1.5 py-px font-mono text-xs text-fg-muted">
          {trigger.type}
        </span>
      }
    >
      <div className="grid gap-3 text-sm">
        {trigger.type === 'webhook' && (
          <>
            <div className="grid gap-1">
              <span className="font-medium">Webhook URL</span>
              <span className="flex min-w-0 items-center gap-2">
                <code className="min-w-0 truncate rounded-control border bg-bg px-2 py-1 font-mono text-xs">
                  {url}
                </code>
                <CopyButton value={url} label="webhook URL" />
              </span>
            </div>
            <p className="m-0">
              Send the secret in the <code className="font-mono">X-Relay-Secret</code> header.
            </p>
          </>
        )}
        {trigger.type === 'schedule' && (
          <p className="m-0">
            Runs on the schedule <code className="font-mono">{trigger.cron ?? ''}</code>
            {trigger.timezone === undefined ? '' : ` (${trigger.timezone})`}. It can also start from
            the API:
          </p>
        )}
        {trigger.type !== 'webhook' && trigger.type !== 'schedule' && (
          <p className="m-0">Starts from the console&apos;s Run now or the API:</p>
        )}
        {trigger.type !== 'webhook' && (
          <p className="m-0 text-fg-muted">
            The run&apos;s input goes in <code className="font-mono">input</code>; the API key comes
            from Settings.
          </p>
        )}
        <div className="grid gap-1">
          <span className="flex items-center justify-between gap-2">
            <span className="font-medium">Example request</span>
            <CopyButton value={example} label="example request" />
          </span>
          <pre className="m-0 overflow-x-auto rounded-control border bg-bg p-3 font-mono text-xs">
            {example}
          </pre>
        </div>
      </div>
    </Panel>
  );
}
