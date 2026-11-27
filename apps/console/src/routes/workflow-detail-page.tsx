import type { JSX } from 'react';
import type { NodeDefinition, Workflow } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { ErrorBanner } from '../components/error-banner.js';
import { JsonView } from '../components/json-view.js';
import { Loading } from '../components/loading.js';
import { StatusBadge } from '../components/status-badge.js';
import { useWorkflow } from '../hooks/use-workflows.js';

function edges(node: NodeDefinition): string {
  if (node.type === 'condition')
    return `true: ${node.on_true ?? 'end'}, false: ${node.on_false ?? 'end'}`;
  return node.next ?? 'end';
}

function Detail(props: { workflow: Workflow }): JSX.Element {
  const { workflow } = props;
  const { definition } = workflow;
  return (
    <>
      <h2 id="workflow-title">{workflow.name}</h2>
      {workflow.description !== null && <p>{workflow.description}</p>}
      <dl>
        <dt>Id</dt>
        <dd>{workflow.id}</dd>
        <dt>Status</dt>
        <dd>
          <StatusBadge status={workflow.status} />
        </dd>
        <dt>Trigger</dt>
        <dd>{definition.trigger.type}</dd>
        <dt>Entry</dt>
        <dd>{definition.entry}</dd>
        <dt>Step cap</dt>
        <dd>{definition.limits.max_steps}</dd>
        {definition.limits.timeout_seconds !== undefined && (
          <>
            <dt>Timeout</dt>
            <dd>{definition.limits.timeout_seconds} s</dd>
          </>
        )}
        {definition.limits.max_ai_tokens !== undefined && (
          <>
            <dt>AI token cap</dt>
            <dd>{definition.limits.max_ai_tokens}</dd>
          </>
        )}
      </dl>
      <p>
        <a href={hrefFor({ name: 'runs', workflowId: workflow.id })}>Runs of this workflow</a>
      </p>
      <h3>Nodes</h3>
      <table>
        <thead>
          <tr>
            <th scope="col">Id</th>
            <th scope="col">Type</th>
            <th scope="col">Goes to</th>
          </tr>
        </thead>
        <tbody>
          {definition.nodes.map((node) => (
            <tr key={node.id}>
              <td>{node.id}</td>
              <td>{node.type}</td>
              <td>{edges(node)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>Definition</h3>
      <JsonView value={definition} label="Workflow definition" />
    </>
  );
}

/** Read-only on purpose: workflows are created and published through the API (REQ-029). */
export function WorkflowDetailPage(props: { workflowId: string }): JSX.Element {
  const workflow = useWorkflow(props.workflowId);
  return (
    <section aria-labelledby="workflow-title">
      {!workflow.isSuccess && <h2 id="workflow-title">Workflow {props.workflowId}</h2>}
      {workflow.isPending && <Loading />}
      {workflow.isError && <ErrorBanner error={workflow.error} />}
      {workflow.isSuccess && <Detail workflow={workflow.data} />}
    </section>
  );
}
