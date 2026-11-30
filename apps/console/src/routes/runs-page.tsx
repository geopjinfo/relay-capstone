import type { JSX } from 'react';
import { hrefFor } from '../app/router.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { StatusBadge } from '../components/status-badge.js';
import { Time } from '../components/time.js';
import { useRunHistory } from '../hooks/use-runs.js';

export function RunsPage(props: { workflowId: string | null }): JSX.Element {
  const { workflowId } = props;
  const history = useRunHistory(workflowId);
  const { first } = history;
  return (
    <section aria-labelledby="runs-title">
      <h1 id="runs-title">{workflowId === null ? 'Runs' : `Runs of ${workflowId}`}</h1>
      {workflowId !== null && (
        <p>
          <a href={hrefFor({ name: 'runs', workflowId: null })}>Show runs of every workflow</a>
        </p>
      )}
      {first.isPending && <Loading />}
      {first.isError && <ErrorBanner error={first.error} />}
      {first.isSuccess && history.rows.length === 0 && <p>No runs yet.</p>}
      {history.rows.length > 0 && (
        <table>
          <caption className="visually-hidden">Run history</caption>
          <thead>
            <tr>
              <th scope="col">Run</th>
              <th scope="col">Workflow</th>
              <th scope="col">Status</th>
              <th scope="col">Created</th>
              <th scope="col">Finished</th>
            </tr>
          </thead>
          <tbody>
            {history.rows.map((run) => (
              <tr key={run.run_id}>
                <td>
                  <a href={hrefFor({ name: 'run', runId: run.run_id })}>{run.run_id}</a>
                </td>
                <td>{run.workflow_id}</td>
                <td>
                  <StatusBadge status={run.status} />
                </td>
                <td>
                  <Time value={run.created_at} />
                </td>
                <td>
                  <Time value={run.finished_at} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {history.loadMoreError !== null && <ErrorBanner error={history.loadMoreError} />}
      {history.hasMore && (
        <button type="button" onClick={history.loadMore} disabled={history.loadingMore}>
          {history.loadingMore ? 'Loading more...' : 'Load more'}
        </button>
      )}
    </section>
  );
}
