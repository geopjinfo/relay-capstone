import { lazy, Suspense, type JSX } from 'react';
import type { NodeDefinition, Workflow } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { useSignedIn } from '../app/use-signed-in.js';
import { ErrorBanner } from '../components/error-banner.js';
import { JsonView } from '../components/json-view.js';
import { Loading } from '../components/loading.js';
import { SectionBoundary } from '../components/section-boundary.js';
import { StatusChip } from '../components/status-chip.js';
import { secretBindingsEnabled, useBootFlags } from '../hooks/use-profile.js';
import { useWorkflow } from '../hooks/use-workflows.js';

// v2 only, so a lazy chunk: token tabs never load the audit table (REQ-244 budget).
const AuditHistory = lazy(async () => {
  const m = await import('../components/audit-history.js');
  return { default: m.AuditHistory };
});

// The v2 sections (REQ-250): stats, versions, diff, publish and rollback, also lazy.
const WorkflowOperations = lazy(async () => {
  const m = await import('../components/workflow-operations.js');
  return { default: m.WorkflowOperations };
});

// Production only behind RELAY_SECRET_BINDINGS (REQ-384), so its own chunk.
const TenantSecrets = lazy(async () => {
  const m = await import('./tenant-secrets.js');
  return { default: m.TenantSecrets };
});

// The graph view (REQ-249) is the builder canvas, so it loads with the lazy builder chunk.
const WorkflowGraph = lazy(async () => {
  const m = await import('../graph/graph-view.js');
  return { default: m.WorkflowGraph };
});

// Every edge the node carries, whatever its type, so a draft's misplaced edge still shows.
function edges(node: NodeDefinition): string {
  const parts = [
    node.next != null ? `next: ${node.next}` : null,
    node.on_true != null ? `true: ${node.on_true}` : null,
    node.on_false != null ? `false: ${node.on_false}` : null,
  ].filter((p): p is string => p !== null);
  return parts.length === 0 ? 'end' : parts.join(', ');
}

function Detail(props: { workflow: Workflow }): JSX.Element {
  const { workflow } = props;
  const { definition } = workflow;
  return (
    <>
      <h1 id="workflow-title">{workflow.name}</h1>
      {workflow.description !== null && <p>{workflow.description}</p>}
      <dl>
        <dt>Id</dt>
        <dd>{workflow.id}</dd>
        <dt>Status</dt>
        <dd>
          <StatusChip status={workflow.status} />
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
      <h2>Nodes</h2>
      <div className="table-scroll" role="region" aria-label="Workflow nodes" tabIndex={0}>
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
      </div>
      <h2>Definition</h2>
      <JsonView value={definition} label="Workflow definition" />
    </>
  );
}

// The api already redacts the secret (REQ-045); this is a second line in case it ever doesn't.
const REDACTED = '[Redacted]';
function masked(workflow: Workflow): Workflow {
  const { trigger } = workflow.definition;
  // Widened on purpose: the type says only the placeholder can arrive, the guard is for when it lies.
  const secret: string | undefined = trigger.secret;
  if (secret === undefined || secret === REDACTED) return workflow;
  return {
    ...workflow,
    definition: { ...workflow.definition, trigger: { ...trigger, secret: REDACTED } },
  };
}

/** Reads the boot flags only here, inside the signed-in part, so a token tab makes v1's calls. */
function TenantSecretsSection(props: { workflow: Workflow }): JSX.Element | null {
  if (!secretBindingsEnabled(useBootFlags())) return null;
  return (
    <SectionBoundary fallback="Tenant secrets couldn't be shown. Reload the page to try again.">
      <Suspense fallback={<Loading />}>
        <TenantSecrets workflow={props.workflow} />
      </Suspense>
    </SectionBoundary>
  );
}

/**
 * A token tab gets v1's read-only page (REQ-029): workflows are created and published through the
 * API. A signed-in session adds the last 24 hours, versions with publish and rollback, the diff
 * (REQ-250) and the audit history (REQ-257), each loaded on first use.
 */
export function WorkflowDetailPage(props: {
  workflowId: string;
  /** Two versions the Changes section opens on (REQ-374); its default when null or absent. */
  compare?: { from: number; to: number } | null;
}): JSX.Element {
  const workflow = useWorkflow(props.workflowId);
  const signedIn = useSignedIn();
  return (
    <section aria-labelledby="workflow-title">
      {workflow.data === undefined && <h1 id="workflow-title">Workflow {props.workflowId}</h1>}
      {workflow.isPending && <Loading />}
      {workflow.isError && <ErrorBanner error={workflow.error} />}
      {workflow.data !== undefined && <Detail workflow={masked(workflow.data)} />}
      {/* v2, for a signed-in session only: a token tab keeps v1's page and calls (REQ-257). */}
      {signedIn && workflow.data !== undefined && (
        <>
          <section aria-labelledby="workflow-graph-title" className="grid gap-2">
            <h2 id="workflow-graph-title">Graph</h2>
            <p className="m-0 flex flex-wrap gap-3 text-sm">
              <a href={hrefFor({ name: 'builder', workflowId: workflow.data.id })}>
                Open in builder
              </a>
              <a href={hrefFor({ name: 'workflow_tests', workflowId: workflow.data.id })}>
                Test cases
              </a>
            </p>
            <SectionBoundary fallback="The graph couldn't be drawn. The nodes table above lists every node.">
              <Suspense fallback={<Loading />}>
                <WorkflowGraph definition={masked(workflow.data).definition} />
              </Suspense>
            </SectionBoundary>
          </section>
          <Suspense fallback={<Loading />}>
            <WorkflowOperations workflow={masked(workflow.data)} compare={props.compare ?? null} />
          </Suspense>
          <TenantSecretsSection workflow={workflow.data} />
          {/* Its own boundary, so the tenant secrets can sit above the history (REQ-384). */}
          <Suspense fallback={<Loading />}>
            <AuditHistory targetType="workflow" targetId={workflow.data.id} />
          </Suspense>
        </>
      )}
    </section>
  );
}
