import { lazy, Suspense, type JSX } from 'react';
import type { NodeDefinition, Workflow, WorkspaceRole } from '@relay/contract';
import { useAnnounce } from '../app/announcer.js';
import { hrefFor } from '../app/router.js';
import { useSignedIn, useWorkspaceRole } from '../app/use-signed-in.js';
import { buttonClass } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { FactStrip, type Fact } from '../components/fact-strip.js';
import { JsonView } from '../components/json-view.js';
import { Loading } from '../components/loading.js';
import { PageHeader } from '../components/page-header.js';
import { Panel } from '../components/panel.js';
import { ICON, Pencil } from '../components/icons.js';
import { SectionBoundary } from '../components/section-boundary.js';
import { StatusChip } from '../components/status-chip.js';
import { TAB, TAB_LIST } from '../components/tab-parts.js';
import { TechnicalDetails } from '../components/technical-details.js';
import { secretBindingsEnabled, useBootFlags } from '../hooks/use-profile.js';
import { useWorkflow } from '../hooks/use-workflows.js';
import { WorkflowRecentRuns, WorkflowTrigger } from './workflow-overview-panels.js';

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

// Approvers and viewers can't save a draft. This is the workspace role: the console doesn't know
// the per-workflow role (project caps, workflow grants), so the api still decides on save, and
// "Open in builder" below stays for everyone (D-1818).
const READ_ONLY_ROLES: ReadonlySet<WorkspaceRole> = new Set<WorkspaceRole>(['approver', 'viewer']);

function NodesTable(props: { nodes: readonly NodeDefinition[] }): JSX.Element {
  return (
    <>
      <h2>Nodes</h2>
      <NodesGrid nodes={props.nodes} />
    </>
  );
}

/** The nodes as a table; v1 heads it with a bare h2, the signed-in page with a panel bar. */
function NodesGrid(props: { nodes: readonly NodeDefinition[] }): JSX.Element {
  return (
    <>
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
            {props.nodes.map((node) => (
              <tr key={node.id}>
                <td>{node.id}</td>
                <td>{node.type}</td>
                <td>{edges(node)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function DefinitionJson(props: { workflow: Workflow }): JSX.Element {
  return (
    <>
      <h2>Definition</h2>
      <JsonView value={props.workflow.definition} label="Workflow definition" />
    </>
  );
}

/** A token tab's page, v1's markup as graded (REQ-029). */
function TokenDetail(props: { workflow: Workflow }): JSX.Element {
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
      <NodesTable nodes={definition.nodes} />
      <DefinitionJson workflow={workflow} />
    </>
  );
}

/**
 * A signed-in page as in the app preview (D-2161): the page header with the workflow's actions,
 * a fact strip, then the graph, with the nodes table and the JSON after it for those who need
 * them. A Simple view tucks the JSON away (REQ-359).
 */
// The page's sections below the overview, each a heading the strip can take focus to.
const JUMPS = [
  ['Versions', 'workflow-versions-title'],
  ['Audit history', 'audit-history-title'],
] as const;

/**
 * The preview's tab strip over the workflow page (D-2357). Overview is this page; Runs opens the
 * runs list filtered to the workflow; the rest move focus to their section further down, so
 * every section stays on one page and the links and tests that reach them keep working.
 */
function SectionNav(props: { workflowId: string }): JSX.Element {
  const announce = useAnnounce();
  const jump = (id: string, label: string): void => {
    const heading = document.getElementById(id);
    // The sections load on their own; say so rather than leave a press doing nothing.
    if (heading === null) {
      announce('workflow-sections', `${label} is still loading. Try again in a moment.`);
      return;
    }
    if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
    heading.focus();
    heading.scrollIntoView({ block: 'start' });
  };
  return (
    <nav aria-label="Workflow sections" className={`${TAB_LIST} mt-6`}>
      <a
        href={hrefFor({ name: 'workflow', workflowId: props.workflowId })}
        aria-current="page"
        className={`${TAB} border-accent! text-fg no-underline`}
      >
        Overview
      </a>
      <a
        href={hrefFor({ name: 'runs', workflowId: props.workflowId })}
        className={`${TAB} no-underline hover:text-fg`}
      >
        Runs
      </a>
      {JUMPS.map(([label, id]) => (
        <button
          key={id}
          type="button"
          className={`${TAB} font-normal text-fg-muted! hover:text-fg!`}
          onClick={() => {
            jump(id, label);
          }}
        >
          {label}
        </button>
      ))}
    </nav>
  );
}

function SignedInDetail(props: { workflow: Workflow; canEdit: boolean }): JSX.Element {
  const { workflow } = props;
  const { definition } = workflow;
  const { limits } = definition;
  const facts: Fact[] = [
    { term: 'Status', value: <StatusChip status={workflow.status} /> },
    { term: 'Trigger', value: definition.trigger.type, mono: true },
    { term: 'Entry', value: definition.entry, mono: true },
    { term: 'Step cap', value: limits.max_steps, mono: true },
    ...(limits.timeout_seconds === undefined
      ? []
      : [{ term: 'Timeout', value: `${String(limits.timeout_seconds)} s`, mono: true }]),
    ...(limits.max_ai_tokens === undefined
      ? []
      : [{ term: 'AI token cap', value: limits.max_ai_tokens, mono: true }]),
  ];
  return (
    <>
      <PageHeader
        titleId="workflow-title"
        title={workflow.name}
        eyebrow={<span className="font-mono normal-case">{workflow.id}</span>}
        actions={
          <>
            <a href={hrefFor({ name: 'runs', workflowId: workflow.id })}>Runs of this workflow</a>
            <a href={hrefFor({ name: 'workflow_tests', workflowId: workflow.id })}>Test cases</a>
            {props.canEdit && (
              <a
                href={hrefFor({ name: 'builder', workflowId: workflow.id })}
                className={buttonClass()}
              >
                <Pencil {...ICON} />
                Edit in builder
              </a>
            )}
          </>
        }
      />
      <FactStrip facts={facts} />
      <SectionNav workflowId={workflow.id} />
      {/* Framed as the preview's "How it runs" panel (D-2354): graph, then what the flow does. */}
      <div className="mt-4 grid gap-4">
        <Panel
          titleId="workflow-graph-title"
          title="Graph"
          flush
          actions={
            <a href={hrefFor({ name: 'builder', workflowId: workflow.id })} className="text-sm">
              Open in builder
            </a>
          }
        >
          <div className="p-2">
            <SectionBoundary fallback="The graph couldn't be drawn. The nodes table below lists every node.">
              <Suspense fallback={<Loading />}>
                <WorkflowGraph definition={definition} />
              </Suspense>
            </SectionBoundary>
          </div>
          {workflow.description !== null && (
            <p className="m-0 border-t border-border px-4 py-3 text-sm text-fg-muted">
              {workflow.description}
            </p>
          )}
        </Panel>
        {/* Recent runs beside how a run starts, as the preview's overview pairs them (D-2357). */}
        <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] xl:items-start">
          <WorkflowRecentRuns workflowId={workflow.id} />
          <WorkflowTrigger workflow={workflow} />
        </div>
        <Panel titleId="workflow-nodes-title" title="Nodes" flush>
          <div className="p-2">
            <NodesGrid nodes={definition.nodes} />
          </div>
        </Panel>
      </div>
      <TechnicalDetails about="workflow definition">
        <DefinitionJson workflow={workflow} />
      </TechnicalDetails>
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
  const role = useWorkspaceRole();
  const canEdit = role === null || !READ_ONLY_ROLES.has(role);
  return (
    <section aria-labelledby="workflow-title">
      {workflow.data === undefined && <h1 id="workflow-title">Workflow {props.workflowId}</h1>}
      {workflow.isPending && <Loading />}
      {workflow.isError && <ErrorBanner error={workflow.error} />}
      {workflow.data !== undefined &&
        (signedIn ? (
          <SignedInDetail workflow={masked(workflow.data)} canEdit={canEdit} />
        ) : (
          <TokenDetail workflow={masked(workflow.data)} />
        ))}
      {/* v2, for a signed-in session only: a token tab keeps v1's page and calls (REQ-257). */}
      {signedIn && workflow.data !== undefined && (
        <>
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
