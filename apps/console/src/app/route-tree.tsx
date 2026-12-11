import { useApi } from '../api/api-context.js';
import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Navigate,
  useRouterState,
  type RouterHistory,
} from '@tanstack/react-router';
import { lazy, Suspense, useEffect, type JSX } from 'react';
import { ApprovalsPage } from '../routes/approvals-page.js';
import { RunDetailPage } from '../routes/run-detail-page.js';
import { RunsPage } from '../routes/runs-page.js';
import { WorkflowsPage } from '../routes/workflows-page.js';
import { version } from './current-route.js';
import { hrefFor } from './router.js';
import {
  approvalFilterSearch,
  parseApprovalFilter,
  type ApprovalsSearchText,
} from './approval-filter.js';
import type { AiRequestsSearchText } from './ai-request-filter.js';
import { auditFilterSearch, parseAuditFilter, type AuditSearchText } from './audit-filter.js';
import { toOverviewRange } from './overview-range.js';
import { parseRunFilter, runFilterSearch, type RunsSearchText } from './run-filter.js';
import { parseStepSeq, type RunSearchText } from './run-step.js';
import { Loading } from '../components/loading.js';
import { PageHeader } from '../components/page-header.js';
import { FeatureOff } from '../components/feature-off.js';
import { EmptyState } from '../components/empty-state.js';
import { byokEnabled, useCachedBootFlags } from '../hooks/use-profile.js';
import { markBuilderOpened } from '../getting-started/checklist.js';
import { pageTransition } from '../motion/transitions.js';
import { rememberCheckoutOutcome } from './billing-return.js';
import { parseSearch, stringifySearch } from './search.js';
import { isAdminSection, isLegacySettingsPage, type AdminSectionId } from './settings.js';
import { Shell } from './shell.js';
import { useSignedIn } from './use-signed-in.js';

/**
 * The v2 pages load on first use (REQ-244, D-394): only signed-in sessions render them, so
 * token tabs and the first load keep v1's size.
 */
const AuditPage = lazy(async () => {
  const module = await import('../routes/audit-page.js');
  return { default: module.AuditPage };
});

const AiRequestsPage = lazy(async () => {
  const module = await import('../routes/ai-requests-page.js');
  return { default: module.AiRequestsPage };
});

const ApprovalsInbox = lazy(async () => {
  const module = await import('../routes/approvals-inbox.js');
  return { default: module.ApprovalsInbox };
});

const ApprovalCardPage = lazy(async () => {
  const module = await import('../routes/approval-card-page.js');
  return { default: module.ApprovalCardPage };
});

const WorkflowsExplorer = lazy(async () => {
  const module = await import('../routes/workflows-explorer.js');
  return { default: module.WorkflowsExplorer };
});

/** A token tab keeps v1's list; a signed-in session gets the v2 one (REQ-250). */
function WorkflowsRoute(props: WorkflowsSearch): JSX.Element {
  const signedIn = useSignedIn();
  if (!signedIn) return <WorkflowsPage />;
  return (
    <Suspense fallback={<Loading />}>
      <WorkflowsExplorer project={props.project} nested={props.nested === '1'} />
    </Suspense>
  );
}

/** `#/workflows?project=…&nested=1`: the list inside one project, and its nested ones (REQ-451). */
export interface WorkflowsSearch {
  project?: string | undefined;
  nested?: string | undefined;
}

const OverviewPage = lazy(async () => {
  const module = await import('../routes/overview-page.js');
  return { default: module.OverviewPage };
});

/**
 * `#/`: a signed-in session's home is the overview (REQ-248), its range in the URL; a token
 * tab's is v1's workflows list, its markup and calls unchanged.
 */
function HomeRoute(props: { range: string | undefined }): JSX.Element {
  const signedIn = useSignedIn();
  if (!signedIn) return <WorkflowsPage />;
  return (
    <Suspense fallback={<Loading />}>
      <OverviewPage range={toOverviewRange(props.range)} />
    </Suspense>
  );
}

const RunsExplorer = lazy(async () => {
  const module = await import('../routes/runs-explorer.js');
  return { default: module.RunsExplorer };
});

/** A search value as sent, or nothing when it's missing, empty or not text. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export { parseSearch, stringifySearch } from './search.js';

function NotFoundPage(): JSX.Element {
  const href = useRouterState({ select: (s) => s.location.href });
  return (
    <EmptyState
      title="Nothing at this address"
      art="404 · NOT FOUND"
      action={
        // A plain link: the button module stays out of the first-load bundle (REQ-244).
        <a href={hrefFor({ name: 'workflows' })}>Go to workflows</a>
      }
    >
      <h1 className="mt-2 mb-1 text-fg">Page not found</h1>
      <p className="m-0">
        Nothing lives at <code>#{href}</code>.
      </p>
    </EmptyState>
  );
}

const rootRoute = createRootRoute({
  component: Shell,
  notFoundComponent: NotFoundPage,
});

export interface HomeSearch {
  range?: string | undefined;
}

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: (search: Record<string, unknown>): HomeSearch => {
    return { range: text(search['range']) };
  },
  component: function IndexRoute(): JSX.Element {
    const { range } = indexRoute.useSearch();
    return <HomeRoute range={range} />;
  },
});

const workflowsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'workflows',
  validateSearch: (search: Record<string, unknown>): WorkflowsSearch => {
    return { project: text(search['project']), nested: text(search['nested']) };
  },
  component: function WorkflowsListRoute(): JSX.Element {
    const search = workflowsRoute.useSearch();
    return <WorkflowsRoute {...search} />;
  },
});

const WorkflowDetailPage = lazy(async () => {
  const module = await import('../routes/workflow-detail-page.js');
  return { default: module.WorkflowDetailPage };
});

/** `?from=&to=` opens the Changes section on those two versions (REQ-374); kept as text. */
export interface WorkflowSearch {
  from?: string | undefined;
  to?: string | undefined;
}

const workflowRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'workflows/$workflowId',
  validateSearch: (search: Record<string, unknown>): WorkflowSearch => ({
    from: text(search['from']),
    to: text(search['to']),
  }),
  component: function WorkflowRoute(): JSX.Element {
    const { workflowId } = workflowRoute.useParams();
    const { from, to } = workflowRoute.useSearch();
    const older = version(from);
    const newer = version(to);
    return (
      <Suspense fallback={<Loading />}>
        <WorkflowDetailPage
          key={workflowId}
          workflowId={workflowId}
          compare={older === null || newer === null ? null : { from: older, to: newer }}
        />
      </Suspense>
    );
  },
});

/** `#/workflows/:id/builder`: the builder canvas (REQ-315), for a signed-in session only. */
const builderRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'workflows/$workflowId/builder',
  component: function BuilderRoute(): JSX.Element {
    const { workflowId } = builderRoute.useParams();
    const signedIn = useSignedIn();
    useEffect(() => {
      // Ticks the getting-started list (REQ-365); only a session can open the builder.
      if (signedIn) markBuilderOpened();
    }, [signedIn]);
    if (!signedIn) {
      return (
        <section aria-labelledby="builder-title">
          <h1 id="builder-title">Builder</h1>
          <p>The builder needs a signed-in session. A token tab can&apos;t open it.</p>
        </section>
      );
    }
    return (
      <Suspense fallback={<Loading />}>
        <BuilderPage key={workflowId} workflowId={workflowId} />
      </Suspense>
    );
  },
});

/** `#/workflows/:id/tests`: the saved test cases (REQ-337), for a signed-in session only. */
const workflowTestsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'workflows/$workflowId/tests',
  component: function WorkflowTestsRoute(): JSX.Element {
    const { workflowId } = workflowTestsRoute.useParams();
    const signedIn = useSignedIn();
    if (!signedIn) {
      return (
        <section aria-labelledby="tests-title">
          <h1 id="tests-title">Tests</h1>
          <p>Saved test cases need a signed-in session. A token tab can&apos;t open them.</p>
        </section>
      );
    }
    return (
      <Suspense fallback={<Loading />}>
        <WorkflowTestsPage key={workflowId} workflowId={workflowId} />
      </Suspense>
    );
  },
});

/**
 * `#/runs?workflowId=…`: the runs list, filtered to one workflow when the param is set. A
 * signed-in session also reads the v2 filters (REQ-246): status, trigger, range, q and sort.
 */
// Each key set to undefined rather than left out: TanStack lays the validated search over the
// raw one, so a left-out key would let `?workflowId=` through as "".
export type RunsSearch = RunsSearchText;

const runsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'runs',
  validateSearch: (search: Record<string, unknown>): RunsSearch => {
    return {
      workflowId: text(search['workflowId']),
      status: text(search['status']),
      trigger: text(search['trigger']),
      range: text(search['range']),
      q: text(search['q']),
      sort: text(search['sort']),
      retrying: text(search['retrying']),
      slow: text(search['slow']),
    };
  },
  component: function RunsRoute(): JSX.Element {
    const search = runsRoute.useSearch();
    const navigate = runsRoute.useNavigate();
    const signedIn = useSignedIn();
    if (!signedIn) {
      const workflowId = search.workflowId ?? null;
      return <RunsPage key={workflowId ?? ''} workflowId={workflowId} />;
    }
    const filter = parseRunFilter(search);
    const query = stringifySearch({ ...runFilterSearch(filter) });
    // Sort only reorders the loaded rows, so it keeps the page (and its loaded pages) mounted.
    const listKey = stringifySearch({ ...runFilterSearch({ ...filter, sort: 'newest' }) });
    return (
      <Suspense fallback={<Loading />}>
        <RunsExplorer
          key={listKey}
          filter={filter}
          query={query}
          onChange={(next) => {
            void navigate({ search: runFilterSearch(next) });
          }}
        />
      </Suspense>
    );
  },
});

// The builder (REQ-315) is the canvas, so it loads with the lazy builder chunk.
const BuilderPage = lazy(async () => {
  const module = await import('../builder/builder-page.js');
  return { default: module.BuilderPage };
});

const WorkflowTestsPage = lazy(async () => {
  const module = await import('../routes/workflow-tests-page.js');
  return { default: module.WorkflowTestsPage };
});

const RunInspector = lazy(async () => {
  const module = await import('../routes/run-inspector.js');
  return { default: module.RunInspector };
});

/**
 * `#/runs/:id?step=N`: a token tab gets v1's run page, its markup and calls unchanged; a
 * signed-in session gets the v2 run detail (REQ-245), the inspected step in the URL. Not keyed
 * by the step, so picking one keeps the page and its poll.
 */
export type RunSearch = RunSearchText;

const runRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'runs/$runId',
  validateSearch: (search: Record<string, unknown>): RunSearch => {
    return { step: text(search['step']) };
  },
  component: function RunRoute(): JSX.Element {
    const { runId } = runRoute.useParams();
    const { step } = runRoute.useSearch();
    const signedIn = useSignedIn();
    if (!signedIn) return <RunDetailPage key={runId} runId={runId} />;
    return (
      <Suspense fallback={<Loading />}>
        <RunInspector key={runId} runId={runId} step={parseStepSeq(step)} />
      </Suspense>
    );
  },
});

/**
 * `#/approvals?…`: a token tab gets v1's pending table, its markup and calls unchanged; a
 * signed-in session gets the two-pane inbox (REQ-247), its tab, facet and open approval in the
 * URL.
 */
export type ApprovalsSearch = ApprovalsSearchText;

const approvalsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'approvals',
  validateSearch: (search: Record<string, unknown>): ApprovalsSearch => {
    return {
      tab: text(search['tab']),
      decision: text(search['decision']),
      approval: text(search['approval']),
    };
  },
  component: function ApprovalsRoute(): JSX.Element {
    const search = approvalsRoute.useSearch();
    const navigate = approvalsRoute.useNavigate();
    const signedIn = useSignedIn();
    if (!signedIn) return <ApprovalsPage />;
    const filter = parseApprovalFilter(search);
    // Not keyed: the inbox keeps its decisions across tabs and remounts its own panes.
    return (
      <Suspense fallback={<Loading />}>
        <ApprovalsInbox
          filter={filter}
          onChange={(next) => {
            void navigate({ search: approvalFilterSearch(next) });
          }}
        />
      </Suspense>
    );
  },
});

/** `#/approve/{id}`: one approval as a card for a phone (REQ-363), a signed-in session only. */
const approvalCardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'approve/$approvalId',
  component: function ApprovalCardRoute(): JSX.Element {
    const { approvalId } = approvalCardRoute.useParams();
    const signedIn = useSignedIn();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <ApprovalCardPage approvalId={approvalId} />
      </Suspense>
    );
  },
});

const SlackLinkPage = lazy(async () => {
  const module = await import('../routes/slack-link-page.js');
  return { default: module.SlackLinkPage };
});

/**
 * `#/link/slack/{code}`: where Relay's Slack link lands (REQ-461 part three), a signed-in session
 * only, since a link joins a Slack account to a person.
 */
const slackLinkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'link/slack/$code',
  component: function SlackLinkRoute(): JSX.Element {
    const { code } = slackLinkRoute.useParams();
    const signedIn = useSignedIn();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <SlackLinkPage key={code} code={code} />
      </Suspense>
    );
  },
});

const TeamsLinkPage = lazy(async () => {
  const module = await import('../routes/teams-link-page.js');
  return { default: module.TeamsLinkPage };
});

/**
 * `#/link/teams/{code}`: where Relay's Teams link lands (REQ-462 part three), a signed-in session
 * only, since a link joins a Teams account to a person.
 */
const teamsLinkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'link/teams/$code',
  component: function TeamsLinkRoute(): JSX.Element {
    const { code } = teamsLinkRoute.useParams();
    const signedIn = useSignedIn();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <TeamsLinkPage key={code} code={code} />
      </Suspense>
    );
  },
});

const IntegrationsPage = lazy(async () => {
  const module = await import('../routes/integrations-page.js');
  return { default: module.IntegrationsPage };
});

/**
 * `#/billing?checkout=done|cancelled`: where Stripe sends the browser back (REQ-771). It
 * carries the outcome over to Admin > Plan and billing (REQ-774).
 */
const billingReturnRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'billing',
  validateSearch: (search: Record<string, unknown>): { checkout?: string | undefined } => ({
    checkout: text(search['checkout']),
  }),
  // Held before render, so a re-render or StrictMode's double render can't record it twice.
  beforeLoad: ({ search }) => {
    rememberCheckoutOutcome(search.checkout);
  },
  component: function BillingReturnRoute(): JSX.Element {
    return <Navigate to="/settings/admin/$page" params={{ page: 'billing' }} replace />;
  },
});

/** `#/integrations`: the integrations catalog (REQ-476), a signed-in session only. */
const integrationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'integrations',
  // Where an OAuth2 consent lands, with its outcome (REQ-466 part three).
  validateSearch: (search: Record<string, unknown>): IntegrationsSearch => {
    return { connection: text(search['connection']), consent: text(search['consent']) };
  },
  component: function IntegrationsRoute(): JSX.Element {
    const signedIn = useSignedIn();
    const back = integrationsRoute.useSearch();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <IntegrationsPage back={back} />
      </Suspense>
    );
  },
});

const IntegrationChangesPage = lazy(async () => {
  const module = await import('../routes/integration-changes-page.js');
  return { default: module.IntegrationChangesPage };
});

/** Kept as text, as every search param is here; the page reads whole numbers from it. */
export interface IntegrationChangesSearch {
  from?: string | undefined;
  to?: string | undefined;
}

/** `#/integrations/{name}/changes?from=&to=`: a re-import diff (REQ-495), a signed-in session only. */
const integrationChangesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'integrations/$integration/changes',
  validateSearch: (search: Record<string, unknown>): IntegrationChangesSearch => ({
    from: text(search['from']),
    to: text(search['to']),
  }),
  component: function IntegrationChangesRoute(): JSX.Element {
    const { integration } = integrationChangesRoute.useParams();
    const { from, to } = integrationChangesRoute.useSearch();
    const navigate = integrationChangesRoute.useNavigate();
    const signedIn = useSignedIn();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <IntegrationChangesPage
          key={integration}
          integration={integration}
          from={version(from)}
          to={version(to)}
          onVersions={(older, newer) => {
            void navigate({ search: { from: String(older), to: String(newer) } });
          }}
        />
      </Suspense>
    );
  },
});

const KnowledgeBasePage = lazy(async () => {
  const module = await import('../routes/knowledge-base-page.js');
  return { default: module.KnowledgeBasePage };
});

/** `#/knowledge/{name}`: one knowledge base's documents (REQ-475), a signed-in session only. */
const knowledgeBaseRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'knowledge/$base',
  component: function KnowledgeBaseRoute(): JSX.Element {
    const { base } = knowledgeBaseRoute.useParams();
    const navigate = knowledgeBaseRoute.useNavigate();
    const signedIn = useSignedIn();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <KnowledgeBasePage
          key={base}
          base={base}
          onRemoved={() => {
            void navigate({ to: '/integrations' });
          }}
        />
      </Suspense>
    );
  },
});

const TemplatesPage = lazy(async () => {
  const module = await import('../routes/templates-page.js');
  return { default: module.TemplatesPage };
});

/** `#/templates`: the template gallery (REQ-342), a signed-in session only. */
const templatesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'templates',
  component: function TemplatesRoute(): JSX.Element {
    const signedIn = useSignedIn();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <TemplatesPage />
      </Suspense>
    );
  },
});

const UseTemplatePage = lazy(async () => {
  const module = await import('../routes/use-template-page.js');
  return { default: module.UseTemplatePage };
});

/** `#/templates/{id}/use`: the use-template wizard (REQ-343), a signed-in session only. */
const templateUseRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'templates/$templateId/use',
  component: function TemplateUseRoute(): JSX.Element {
    const { templateId } = templateUseRoute.useParams();
    const signedIn = useSignedIn();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <UseTemplatePage key={templateId} templateId={templateId} />
      </Suspense>
    );
  },
});

const DescribeStartPage = lazy(async () => {
  const module = await import('../routes/describe-start-page.js');
  return { default: module.DescribeStartPage };
});

/** `#/describe`: start a workflow from plain English (REQ-328), a signed-in session only. */
const describeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'describe',
  component: function DescribeRoute(): JSX.Element {
    const signedIn = useSignedIn();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <DescribeStartPage />
      </Suspense>
    );
  },
});

const NewWorkflowPage = lazy(async () => {
  const module = await import('../routes/new-workflow-page.js');
  return { default: module.NewWorkflowPage };
});

/** `#/new`: the new-workflow start screen (REQ-519), a signed-in session only. */
const newWorkflowRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'new',
  component: function NewWorkflowRoute(): JSX.Element {
    const signedIn = useSignedIn();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <NewWorkflowPage />
      </Suspense>
    );
  },
});

export interface IntegrationsSearch {
  connection?: string | undefined;
  consent?: string | undefined;
}

/** `#/settings/audit?…`: the audit log (REQ-257), its filters and open event in the URL. */
export type AuditSearch = AuditSearchText;

const auditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'settings/audit',
  validateSearch: (search: Record<string, unknown>): AuditSearch => {
    return {
      area: text(search['area']),
      outcome: text(search['outcome']),
      channel: text(search['channel']),
      actor: text(search['actor']),
      range: text(search['range']),
      target: text(search['target']),
      event: text(search['event']),
    };
  },
  component: function AuditRoute(): JSX.Element {
    const search = auditRoute.useSearch();
    const navigate = auditRoute.useNavigate();
    const signedIn = useSignedIn();
    if (!signedIn) {
      return (
        <section aria-labelledby="audit-title">
          <h1 id="audit-title">Audit log</h1>
          <p>The audit log needs a signed-in session. A token tab can&apos;t open it.</p>
        </section>
      );
    }
    const filter = parseAuditFilter(search);
    // Opening an event doesn't refetch: the list is keyed by its filters only.
    const listKey = stringifySearch({ ...auditFilterSearch({ ...filter, event: null }) });
    return (
      <Suspense fallback={<Loading />}>
        <AuditPage
          key={listKey}
          filter={filter}
          onChange={(next) => {
            void navigate({ search: auditFilterSearch(next) });
          }}
        />
      </Suspense>
    );
  },
});

/** `#/ai/requests?…`: the AI gateway's request log (REQ-419), its filters in the URL. */
export type AiRequestsSearch = AiRequestsSearchText;

const SampleRunPage = lazy(async () => {
  const module = await import('../routes/sample-run-page.js');
  return { default: module.SampleRunPage };
});

/** `#/getting-started/sample-run?step=N`: the recorded run (REQ-365), a signed-in session only. */
const sampleRunRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'getting-started/sample-run',
  validateSearch: (search: Record<string, unknown>): RunSearch => {
    return { step: text(search['step']) };
  },
  component: function SampleRunRoute(): JSX.Element {
    const { step } = sampleRunRoute.useSearch();
    const signedIn = useSignedIn();
    if (!signedIn) return <NotFoundPage />;
    return (
      <Suspense fallback={<Loading />}>
        <SampleRunPage step={parseStepSeq(step)} />
      </Suspense>
    );
  },
});

const AI_REQUEST_KEYS = [
  'route',
  'connection',
  'model',
  'status',
  'fallback',
  'range',
  'run',
  'step',
  'trace',
] as const;

const aiRequestsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'ai/requests',
  validateSearch: (search: Record<string, unknown>): AiRequestsSearch =>
    Object.fromEntries(AI_REQUEST_KEYS.map((key) => [key, text(search[key])])),
  component: function AiRequestsRoute(): JSX.Element {
    const search = aiRequestsRoute.useSearch();
    const navigate = aiRequestsRoute.useNavigate();
    const signedIn = useSignedIn();
    if (!signedIn) {
      return (
        <section aria-labelledby="ai-requests-title">
          <h1 id="ai-requests-title">AI requests</h1>
          <p>The AI request log needs a signed-in session. A token tab can&apos;t open it.</p>
        </section>
      );
    }
    // The page parses the filters itself, so their rules load with its chunk.
    return (
      <Suspense fallback={<Loading />}>
        <AiRequestsPage
          search={search}
          onChange={(next) => {
            void navigate({ search: next });
          }}
        />
      </Suspense>
    );
  },
});

const AiUsagePage = lazy(async () => {
  const module = await import('../routes/ai-usage-page.js');
  return { default: module.AiUsagePage };
});

/** `#/ai/usage?range=`: AI spend from the cost ledger (REQ-418), its window in the URL. */
const aiUsageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'ai/usage',
  validateSearch: (search: Record<string, unknown>): { range?: string | undefined } => ({
    range: text(search['range']),
  }),
  component: function AiUsageRoute(): JSX.Element {
    const search = aiUsageRoute.useSearch();
    const navigate = aiUsageRoute.useNavigate();
    const signedIn = useSignedIn();
    if (!signedIn) {
      return (
        <section aria-labelledby="ai-usage-title">
          <h1 id="ai-usage-title">AI usage</h1>
          <p>The AI usage page needs a signed-in session. A token tab can&apos;t open it.</p>
        </section>
      );
    }
    return (
      <Suspense fallback={<Loading />}>
        <AiUsagePage
          search={search}
          onChange={(next) => {
            void navigate({ search: next });
          }}
        />
      </Suspense>
    );
  },
});

const AiEvalsPage = lazy(async () => {
  const module = await import('../routes/ai-evals-page.js');
  return { default: module.AiEvalsPage };
});

/** `#/ai/evals?suite=&run=`: eval suites and their runs (REQ-283), the selection in the URL. */
const aiEvalsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'ai/evals',
  validateSearch: (
    search: Record<string, unknown>,
  ): { suite?: string | undefined; run?: string | undefined } => ({
    suite: text(search['suite']),
    run: text(search['run']),
  }),
  component: function AiEvalsRoute(): JSX.Element {
    const search = aiEvalsRoute.useSearch();
    const navigate = aiEvalsRoute.useNavigate();
    const signedIn = useSignedIn();
    if (!signedIn) {
      return (
        <section aria-labelledby="ai-evals-title">
          <h1 id="ai-evals-title">AI evals</h1>
          <p>The AI evals page needs a signed-in session. A token tab can&apos;t open it.</p>
        </section>
      );
    }
    return (
      <Suspense fallback={<Loading />}>
        <AiEvalsPage
          search={search}
          onChange={(next) => {
            void navigate({ search: next });
          }}
        />
      </Suspense>
    );
  },
});

const AddonsPanel = lazy(async () => {
  const module = await import('../routes/addons/addons-panel.js');
  return { default: module.AddonsPanel };
});

/** `#/ai/addons`: the compiler and a gateway chat on the member's own model key (REQ-653). */
const aiAddonsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'ai/addons',
  component: function AiAddonsRoute(): JSX.Element {
    const signedIn = useSignedIn();
    const { client } = useApi();
    // From the cache the shell fills, so this page asks for nothing more; unknown is not off.
    const boot = useCachedBootFlags();
    const offHere = boot !== undefined && !byokEnabled(boot);
    return (
      <section aria-labelledby="ai-addons-title" className="grid min-w-0 content-start gap-4">
        <PageHeader
          titleId="ai-addons-title"
          title="AI add-ons"
          eyebrow="AI · Your own model key"
        />
        {signedIn && offHere ? (
          <FeatureOff
            name="AI add-ons"
            what="The workflow compiler and a gateway chat that run on your own model key."
          >
            The AI add-ons are off. They need the production profile with RELAY_BYOK on.
          </FeatureOff>
        ) : signedIn ? (
          <Suspense fallback={<Loading />}>
            <AddonsPanel client={client} base="/addons" />
          </Suspense>
        ) : (
          <p>The AI add-ons page needs a signed-in session. A token tab can&apos;t open it.</p>
        )}
      </section>
    );
  },
});

const AppearancePage = lazy(async () => {
  const module = await import('../routes/settings-page.js');
  return { default: module.AppearancePage };
});

const AccountPage = lazy(async () => {
  const module = await import('../routes/account-page.js');
  return { default: module.AccountPage };
});

const AdminPage = lazy(async () => {
  const module = await import('../routes/admin-page.js');
  return { default: module.AdminPage };
});

const SIGN_IN_FOR_SETTINGS = 'Settings need a signed-in session.';

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'settings/$page',
  // A provider link from the Account page comes back with one of these (REQ-722); the data
  // export's email links with `export` (REQ-726).
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    linked?: string | undefined;
    error?: string | undefined;
    export?: string | undefined;
  } => ({
    linked: text(search['linked']),
    error: text(search['error']),
    export: text(search['export']),
  }),
  component: function SettingsRoute(): JSX.Element {
    const { page } = settingsRoute.useParams();
    const returned = settingsRoute.useSearch();
    const signedIn = useSignedIn();
    if (!isLegacySettingsPage(page)) return <NotFoundPage />;
    if (!signedIn) return <p>{SIGN_IN_FOR_SETTINGS}</p>;
    if (page !== 'appearance' && page !== 'account')
      return <Navigate to="/settings/admin/$page" params={{ page }} replace />;
    return (
      <Suspense fallback={<Loading />}>
        {page === 'account' ? (
          <AccountPage returned={returned} exportId={returned.export} />
        ) : (
          <AppearancePage />
        )}
      </Suspense>
    );
  },
});

function SignedInAdmin({ page }: { page: 'admin' | AdminSectionId }): JSX.Element {
  const signedIn = useSignedIn();
  if (!signedIn) return <p>{SIGN_IN_FOR_SETTINGS}</p>;
  return (
    <Suspense fallback={<Loading />}>
      <AdminPage page={page} />
    </Suspense>
  );
}

const adminRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'settings/admin',
  component: () => <SignedInAdmin page="admin" />,
});

const adminSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'settings/admin/$page',
  component: function AdminSectionRoute(): JSX.Element {
    const { page } = adminSectionRoute.useParams();
    return isAdminSection(page) ? <SignedInAdmin page={page} /> : <NotFoundPage />;
  },
});

/** `#/sign-in?error=…`: where an OIDC sign-in returns (REQ-211). */
export interface SignInSearch {
  error?: string | undefined;
}

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'sign-in',
  validateSearch: (search: Record<string, unknown>): SignInSearch => {
    return { error: text(search['error']) };
  },
  // Signed in already, so the shell moves on to the home page.
  component: function SignInRoute(): JSX.Element {
    return <HomeRoute range={undefined} />;
  },
});

const OperatorOrgsPage = lazy(async () => {
  const module = await import('../routes/operator/orgs-page.js');
  return { default: module.OperatorOrgsPage };
});

const OperatorOrgPage = lazy(async () => {
  const module = await import('../routes/operator/org-page.js');
  return { default: module.OperatorOrgPage };
});

const SIGN_IN_FOR_OPERATOR = 'The operator pages need a signed-in session.';

/** `#/operator/orgs?cursor=…`: the page of orgs (REQ-780), its place in the URL. */
export interface OperatorOrgsSearch {
  cursor?: string | undefined;
}

const operatorOrgsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'operator/orgs',
  validateSearch: (search: Record<string, unknown>): OperatorOrgsSearch => {
    return { cursor: text(search['cursor']) };
  },
  component: function OperatorOrgsRoute(): JSX.Element {
    const { cursor } = operatorOrgsRoute.useSearch();
    const signedIn = useSignedIn();
    if (!signedIn) return <p>{SIGN_IN_FOR_OPERATOR}</p>;
    return (
      <Suspense fallback={<Loading />}>
        <OperatorOrgsPage cursor={cursor ?? null} />
      </Suspense>
    );
  },
});

/** `#/operator/orgs/:id?ws=…&run=…`: one org, and the support run open on it (REQ-781). */
export interface OperatorOrgSearch {
  ws?: string | undefined;
  run?: string | undefined;
}

const operatorOrgRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'operator/orgs/$orgId',
  validateSearch: (search: Record<string, unknown>): OperatorOrgSearch => {
    return { ws: text(search['ws']), run: text(search['run']) };
  },
  component: function OperatorOrgRoute(): JSX.Element {
    const { orgId } = operatorOrgRoute.useParams();
    const { ws, run } = operatorOrgRoute.useSearch();
    const signedIn = useSignedIn();
    if (!signedIn) return <p>{SIGN_IN_FOR_OPERATOR}</p>;
    const open = ws !== undefined && run !== undefined ? { workspace: ws, id: run } : null;
    return (
      <Suspense fallback={<Loading />}>
        <OperatorOrgPage key={orgId} orgId={orgId} run={open} />
      </Suspense>
    );
  },
});

const SupportDeskGate = lazy(async () => {
  const module = await import('../routes/support-desk-gate.js');
  return { default: module.SupportDeskGate };
});

const supportDeskRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'showcases/support',
  component: function SupportDeskRoute(): JSX.Element {
    return (
      <Suspense fallback={<Loading />}>
        <SupportDeskGate />
      </Suspense>
    );
  },
});

export const routeTree = rootRoute.addChildren([
  supportDeskRoute,
  indexRoute,
  workflowsRoute,
  workflowRoute,
  builderRoute,
  workflowTestsRoute,
  runsRoute,
  runRoute,
  sampleRunRoute,
  approvalsRoute,
  approvalCardRoute,
  slackLinkRoute,
  teamsLinkRoute,
  auditRoute,
  aiRequestsRoute,
  aiUsageRoute,
  aiEvalsRoute,
  aiAddonsRoute,
  integrationsRoute,
  billingReturnRoute,
  integrationChangesRoute,
  knowledgeBaseRoute,
  templatesRoute,
  templateUseRoute,
  describeRoute,
  newWorkflowRoute,
  settingsRoute,
  adminRoute,
  adminSectionRoute,
  operatorOrgsRoute,
  operatorOrgRoute,
  signInRoute,
]);

/**
 * The console router (REQ-243): TanStack Router over hash history, because `/console/` is a
 * static build the api serves without rewrites. One per `App`, each with its own history, so
 * a fresh mount always starts from the address bar. The shell reads the session store from
 * React context, not router context, because router context only exists after a load.
 */
export function createConsoleRouter(history: RouterHistory = createHashHistory()) {
  const router = createRouter({
    routeTree,
    history,
    parseSearch,
    stringifySearch,
    // No loaders: pages fetch through TanStack Query, so nothing to preload or wait on.
    defaultPreload: false,
    // A new page opens at the top; back and forward return to where that page was left, as
    // the browser did for v1's hash links. Positions are kept per history entry.
    scrollRestoration: true,
    // A new page fades in and an opened run's id moves into its heading (REQ-351).
    defaultViewTransition: pageTransition(),
  });
  // Matched now, not after the first load, so the first render already shows the page: no
  // route has a loader, so each match is complete as soon as it's matched. Graded tests read
  // the token prompt and each page's loading state on the very first render.
  const { pathname, search } = router.latestLocation;
  router.stores.setMatches(router.matchRoutes(pathname, search));
  return router;
}

export type ConsoleRouter = ReturnType<typeof createConsoleRouter>;

declare module '@tanstack/react-router' {
  interface Register {
    router: ConsoleRouter;
  }
}
