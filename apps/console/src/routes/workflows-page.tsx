import type { JSX } from 'react';
import { hrefFor } from '../app/router.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { StatusBadge } from '../components/status-badge.js';
import { useWorkflows } from '../hooks/use-workflows.js';

export function WorkflowsPage(): JSX.Element {
  const workflows = useWorkflows();
  return (
    <section aria-labelledby="workflows-title">
      <h2 id="workflows-title">Workflows</h2>
      {workflows.isPending && <Loading />}
      {workflows.isError && <ErrorBanner error={workflows.error} />}
      {workflows.isSuccess && workflows.data.length === 0 && <p>No workflows yet.</p>}
      {workflows.isSuccess && workflows.data.length > 0 && (
        <table>
          <thead>
            <tr>
              <th scope="col">Id</th>
              <th scope="col">Name</th>
              <th scope="col">Status</th>
              <th scope="col">Trigger</th>
              <th scope="col">Runs</th>
            </tr>
          </thead>
          <tbody>
            {workflows.data.map((w) => (
              <tr key={w.id}>
                <td>
                  <a href={hrefFor({ name: 'workflow', workflowId: w.id })}>{w.id}</a>
                </td>
                <td>{w.name}</td>
                <td>
                  <StatusBadge status={w.status} />
                </td>
                <td>{w.trigger_type}</td>
                <td>
                  <a
                    href={hrefFor({ name: 'runs', workflowId: w.id })}
                    aria-label={`Runs of ${w.id}`}
                  >
                    Runs
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
