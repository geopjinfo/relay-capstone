import type { JSX } from 'react';
import type { WorkflowStatsRow } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { formatRate, runsHref } from '../app/workflow-stats.js';
import { Button } from '../components/button.js';
import { Duration } from '../components/duration.js';
import { TeachingEmptyState } from '../components/teaching-empty-state.js';
import { EMPTY_STATES } from '../copy/copy.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { RelativeTime } from '../components/relative-time.js';
import { StatusChip } from '../components/status-chip.js';
import { useWorkflowPages, useWorkflowStats } from '../hooks/use-workflow-console.js';

// Under 768 px each row is a card: cells stack, each led by its column name (as the runs list).
const CELL =
  'max-md:flex max-md:gap-2 max-md:border-0 max-md:py-0.5 max-md:before:w-28 ' +
  'max-md:before:shrink-0 max-md:before:text-fg-muted max-md:before:content-[attr(data-label)]';

/** The 24-hour cells; unknown while the stats load or after they fail, which a line explains. */
function StatCells(props: {
  workflowId: string;
  row: WorkflowStatsRow | undefined;
  known: boolean;
  now: number;
}): JSX.Element {
  const { workflowId, row, known, now } = props;
  if (!known) {
    return (
      <>
        {['Runs, 24 h', 'Success', 'p50', 'Last run'].map((label) => (
          <td key={label} data-label={label} className={CELL}>
            <span aria-hidden="true">–</span>
            <span className="visually-hidden">unknown</span>
          </td>
        ))}
      </>
    );
  }
  const failed = row?.runs.by_status.failed ?? 0;
  const p50 = row?.duration_ms.p50 ?? null;
  return (
    <>
      <td role="cell" data-label="Runs, 24 h" className={`${CELL} tabular-nums`}>
        <span className="flex flex-wrap items-baseline gap-x-2">
          <a href={runsHref(workflowId)}>
            {row?.runs.total ?? 0}{' '}
            <span className="visually-hidden">runs of {workflowId} in 24 hours</span>
          </a>
          {failed > 0 && (
            <a href={runsHref(workflowId, 'failed')} className="text-xs text-danger-text">
              {failed} failed <span className="visually-hidden">runs of {workflowId}</span>
            </a>
          )}
        </span>
      </td>
      <td role="cell" data-label="Success" className={`${CELL} tabular-nums`}>
        {formatRate(row?.success_rate ?? null)}
      </td>
      <td role="cell" data-label="p50" className={CELL}>
        {p50 === null ? '–' : <Duration ms={p50} />}
      </td>
      <td role="cell" data-label="Last run" className={CELL}>
        <RelativeTime value={row?.last_run_at ?? null} now={now} empty="none in 24 h" />
      </td>
    </>
  );
}

/**
 * The workflows list for a signed-in session (REQ-250): every workflow, newest first in pages of
 * 50, with its last 24 hours of runs from `GET /stats/workflows` (D-410), refreshed every 30 s.
 * Counts link to the runs list filtered the same way. A stats failure leaves the list usable and
 * says so. Projects (folders) come with REQ-451.
 */
export function WorkflowsExplorer(): JSX.Element {
  const list = useWorkflowPages();
  const stats = useWorkflowStats(null);
  const byId = new Map((stats.data?.workflows ?? []).map((w) => [w.workflow_id, w]));
  // After a failed poll the old numbers stay cached, but the page no longer vouches for them.
  const known = stats.data !== undefined && !stats.isError;
  return (
    <section aria-labelledby="workflows-title" className="grid gap-3">
      <h1 id="workflows-title">Workflows</h1>
      {list.isPending && <Loading />}
      {list.error !== null && <ErrorBanner error={list.error} />}
      {list.isSuccess && list.workflows.length === 0 && (
        <TeachingEmptyState copy={EMPTY_STATES.workflows} />
      )}
      {/* Mounted from the start, so a screen reader announces the text when it appears. */}
      <p role="status" className="m-0 text-sm text-fg-muted empty:hidden">
        {stats.isError
          ? 'The 24-hour stats couldn’t load, so those columns are blank. The list still works.'
          : null}
      </p>
      {list.workflows.length > 0 && (
        <table role="table" className="max-md:block">
          <caption className="visually-hidden">
            Workflows, newest first, with runs created in the last 24 hours
          </caption>
          <thead role="rowgroup" className="max-md:sr-only">
            <tr role="row">
              <th role="columnheader" scope="col">
                Workflow
              </th>
              <th role="columnheader" scope="col">
                Status
              </th>
              <th role="columnheader" scope="col">
                Trigger
              </th>
              <th role="columnheader" scope="col">
                Runs, 24 h
              </th>
              <th role="columnheader" scope="col">
                Success
              </th>
              <th role="columnheader" scope="col">
                p50
              </th>
              <th role="columnheader" scope="col">
                Last run
              </th>
            </tr>
          </thead>
          <tbody role="rowgroup" className="max-md:grid max-md:gap-2">
            {list.workflows.map((w) => (
              <tr
                role="row"
                key={w.id}
                className="max-md:block max-md:rounded-control max-md:border max-md:border-border max-md:p-2"
              >
                <td role="cell" data-label="Workflow" className={CELL}>
                  <span className="grid">
                    <a href={hrefFor({ name: 'workflow', workflowId: w.id })}>{w.name}</a>
                    <span className="font-mono text-xs text-fg-muted">{w.id}</span>
                  </span>
                </td>
                <td role="cell" data-label="Status" className={CELL}>
                  <StatusChip status={w.status} labelled />
                </td>
                <td role="cell" data-label="Trigger" className={CELL}>
                  {w.trigger_type}
                </td>
                <StatCells
                  workflowId={w.id}
                  row={byId.get(w.id)}
                  known={known}
                  now={stats.dataUpdatedAt}
                />
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {list.loadMoreError !== null && <ErrorBanner error={list.loadMoreError} />}
      {list.hasMore && (
        <Button
          variant="secondary"
          className="justify-self-start"
          onClick={list.loadMore}
          disabled={list.loadingMore}
        >
          {list.loadingMore ? 'Loading more...' : 'Load more'}
        </Button>
      )}
    </section>
  );
}
