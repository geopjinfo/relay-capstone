import type {
  SaveWorkspaceTemplateRequest,
  TemplatePreview,
  TemplatePreviewRequest,
  WorkspaceTemplate,
  AiHealth,
  StepRetries,
  ApprovalReceiptChain,
  ExampleList,
  ExampleLoadResponse,
  ExampleRemoveResponse,
  PutSecretBindingsRequest,
  SecretBindingList,
  TenantSecretBindings,
  BuilderDraftResponse,
  BuilderView,
  CompileDraftResponse,
  CompileRefusalResponse,
  DescribedDraftResponse,
  WorkflowUi,
  WorkflowUiResponse,
  CatalogResponse,
  ApiKey,
  ApiKeyList,
  BuilderPresence,
  CreateApiKeyRequest,
  CreateWebhookRequest,
  DiscoveredWorkflow,
  DiscoveryPage,
  Project,
  ProjectCreate,
  ProjectGrant,
  ProjectGrantRole,
  ProjectGrants,
  Projects,
  ProjectUpdate,
  PutSecretRequest,
  Sample,
  SampleCapture,
  SampleCaptureCreateRequest,
  SampleCaptureOpened,
  SampleCreateRequest,
  SampleList,
  TestCase,
  TestCaseList,
  TestCaseRunResponse,
  TestCaseWrite,
  Schedule,
  SimulateRequest,
  SimulationEvent,
  Secret,
  SecretList,
  SecretSummary,
  SecretVersion,
  UpdateWebhookRequest,
  TeamsConversation,
  TeamsConversationList,
  Webhook,
  WebhookDelivery,
  WebhookDeliveryList,
  WebhookList,
  WebhookWithSecret,
  CreatedApiKey,
  Approval,
  ApprovalSlaResponse,
  ApprovalStatsResponse,
  ApprovalList,
  ApprovalPage,
  ApprovalStatus,
  AuditEventList,
  AuditVerifyResult,
  OrgAuditEventList,
  FlagsResponse,
  CancelResponse,
  DecisionResponse,
  RerunPreview,
  RerunRequest,
  RerunResponse,
  Run,
  RunAcknowledgement,
  RunList,
  RunOverview,
  Stats,
  Step,
  VersionDetail,
  VersionList,
  TriggerResponse,
  ValidateResponse,
  Workflow,
  WorkflowDefinition,
  WorkflowDiff,
  WorkflowList,
  WorkflowPage,
  WorkflowStats,
  RunVersion,
  RunWaitReason,
  StepCommentCreateRequest,
  StepThread,
  StepThreadList,
  FailureStats,
} from '@relay/contract';
import type { ApiClient, ApiResponse } from './api-fetch.js';
import { ApiError } from './api-fetch.js';

// One function per route, so paths are spelled once and pages never build URLs (REQ-042).
const seg = encodeURIComponent;

export async function listWorkflows(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<WorkflowList> {
  return (await client.request<WorkflowList>('/workflows', signal ? { signal } : {})).body;
}

/** The step and trigger catalog with its plain-language overlay (REQ-311): the builder's palette. */
export async function getCatalog(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<CatalogResponse> {
  return (await client.request<CatalogResponse>('/catalog', signal ? { signal } : {})).body;
}

export async function getWorkflow(
  client: ApiClient,
  workflowId: string,
  signal?: AbortSignal,
): Promise<Workflow> {
  return (await client.request<Workflow>(`/workflows/${seg(workflowId)}`, signal ? { signal } : {}))
    .body;
}

export const WORKFLOW_PAGE_SIZE = 50;

/** A project to list workflows from (REQ-451), and whether its nested projects count too. */
export interface WorkflowFolder {
  projectId: string;
  nested: boolean;
}

/** One page of workflows, newest first (REQ-225, REQ-250); `limit` asks for the paged reply. */
export async function listWorkflowPage(
  client: ApiClient,
  cursor: string | null,
  signal?: AbortSignal,
  folder?: WorkflowFolder,
): Promise<WorkflowPage> {
  const query = new URLSearchParams({ limit: String(WORKFLOW_PAGE_SIZE) });
  if (cursor !== null) query.set('cursor', cursor);
  if (folder !== undefined) {
    query.set('project_id', folder.projectId);
    if (folder.nested) query.set('include_subprojects', 'true');
  }
  // The project filter is session-only (REQ-448), so it never goes out with a token.
  const options = {
    ...(signal ? { signal } : {}),
    ...(folder === undefined ? {} : { cookieOnly: true }),
  };
  return (await client.request<WorkflowPage>(`/workflows?${query.toString()}`, options)).body;
}

/**
 * Per-workflow run stats for the api's default window, the 24 hours before now (REQ-250, D-410);
 * one workflow when `workflowId` is set.
 */
export async function getWorkflowStats(
  client: ApiClient,
  workflowId: string | null,
  signal?: AbortSignal,
  /** Each row's runs per hour (REQ-250, D-2362), for the list's bar strip. */
  hourly = false,
): Promise<WorkflowStats> {
  const params = new URLSearchParams();
  if (workflowId !== null) params.set('workflowId', workflowId);
  if (hourly) params.set('hourly', 'true');
  const qs = params.size === 0 ? '' : `?${params.toString()}`;
  return (await client.request<WorkflowStats>(`/stats/workflows${qs}`, signal ? { signal } : {}))
    .body;
}

/** Failed runs in the window grouped by error code (REQ-238); production with failure routing on. */
export async function getFailureStats(
  client: ApiClient,
  query: { from: string | null; workflowId: string | null },
  signal?: AbortSignal,
): Promise<FailureStats> {
  const params = new URLSearchParams();
  if (query.from !== null) params.set('from', query.from);
  if (query.workflowId !== null) params.set('workflowId', query.workflowId);
  const qs = params.size === 0 ? '' : `?${params.toString()}`;
  return (await client.request<FailureStats>(`/stats/failures${qs}`, signal ? { signal } : {}))
    .body;
}

/** A workflow's published versions, newest first, and which one serves (REQ-221). */
export async function listVersions(
  client: ApiClient,
  workflowId: string,
  before: number | null,
  signal?: AbortSignal,
): Promise<VersionList> {
  const qs = before === null ? '' : `?before=${String(before)}`;
  return (
    await client.request<VersionList>(
      `/workflows/${seg(workflowId)}/versions${qs}`,
      signal ? { signal } : {},
    )
  ).body;
}

/** A version number, or the stored draft. */
export type VersionRef = number | 'draft';

/** One published version with its definition (REQ-221); its secret reads as the placeholder. */
export async function getWorkflowVersion(
  client: ApiClient,
  workflowId: string,
  version: number,
  signal?: AbortSignal,
): Promise<VersionDetail> {
  return (
    await client.request<VersionDetail>(
      `/workflows/${seg(workflowId)}/versions/${String(version)}`,
      signal ? { signal } : {},
    )
  ).body;
}

/** Each ai step's outcomes over the workflow's newest runs (REQ-376, production profile). */
export async function getAiHealth(
  client: ApiClient,
  workflowId: string,
  signal?: AbortSignal,
): Promise<AiHealth> {
  return (
    await client.request<AiHealth>(
      `/workflows/${seg(workflowId)}/ai-health`,
      signal ? { signal } : {},
    )
  ).body;
}

/** The structural changes from one version, or the draft, to another (REQ-221). */
export async function getWorkflowDiff(
  client: ApiClient,
  workflowId: string,
  from: VersionRef,
  to: VersionRef,
  signal?: AbortSignal,
): Promise<WorkflowDiff> {
  const qs = new URLSearchParams({ from: String(from), to: String(to) }).toString();
  return (
    await client.request<WorkflowDiff>(
      `/workflows/${seg(workflowId)}/diff?${qs}`,
      signal ? { signal } : {},
    )
  ).body;
}

/** Publish's checks and the lint on a definition, with nothing stored (REQ-222, REQ-312). */
export async function validateWorkflow(
  client: ApiClient,
  definition: WorkflowDefinition,
  signal?: AbortSignal,
): Promise<ValidateResponse> {
  return (
    await client.request<ValidateResponse>('/workflows/validate', {
      method: 'POST',
      body: definition,
      ...(signal ? { signal } : {}),
    })
  ).body;
}

/** Creates a workflow as a draft; nothing is published (REQ-030, REQ-519). The builder makes a source's undo handler this way. */
export async function createWorkflow(
  client: ApiClient,
  definition: WorkflowDefinition,
): Promise<Workflow> {
  return (await client.request<Workflow>('/workflows', { method: 'POST', body: definition })).body;
}

/** What the workflow would be saved as a template as, with what was stripped (REQ-345). */
export async function previewWorkspaceTemplate(
  client: ApiClient,
  workflowId: string,
  body: TemplatePreviewRequest,
): Promise<TemplatePreview> {
  return (
    await client.request<TemplatePreview>(`/workflows/${seg(workflowId)}/template-preview`, {
      method: 'POST',
      body,
    })
  ).body;
}

/** Saves the previewed template; a stale `preview_sha256` is a 409 (REQ-345). */
export async function saveWorkspaceTemplate(
  client: ApiClient,
  body: SaveWorkspaceTemplateRequest,
): Promise<WorkspaceTemplate> {
  return (await client.request<WorkspaceTemplate>('/workspace-templates', { method: 'POST', body }))
    .body;
}

/** Replaces the stored definition; a published workflow goes back to draft (D-024). */
export async function updateWorkflow(
  client: ApiClient,
  workflowId: string,
  definition: WorkflowDefinition,
): Promise<Workflow> {
  return (
    await client.request<Workflow>(`/workflows/${seg(workflowId)}`, {
      method: 'PUT',
      body: definition,
    })
  ).body;
}

/** The workflow with its builder layout and the layout's revision (REQ-313); production only. */
export async function getBuilderView(
  client: ApiClient,
  workflowId: string,
  signal?: AbortSignal,
): Promise<BuilderView> {
  return (
    await client.request<BuilderView>(`/workflows/${seg(workflowId)}/builder`, {
      ...(signal ? { signal } : {}),
    })
  ).body;
}

/** Replaces the builder layout at `revision`; a stale one is 409 `revision_conflict`. */
export async function saveBuilderUi(
  client: ApiClient,
  workflowId: string,
  ui: WorkflowUi,
  revision: number,
): Promise<WorkflowUiResponse> {
  return (
    await client.request<WorkflowUiResponse>(`/workflows/${seg(workflowId)}/builder/ui`, {
      method: 'PUT',
      body: { ui },
      ifMatch: revision,
    })
  ).body;
}

/** The builder's autosaved draft (REQ-314), or null; its revision goes in the next If-Match. */
export async function getBuilderDraft(
  client: ApiClient,
  workflowId: string,
  signal?: AbortSignal,
): Promise<BuilderDraftResponse> {
  return (
    await client.request<BuilderDraftResponse>(`/workflows/${seg(workflowId)}/builder/draft`, {
      ...(signal ? { signal } : {}),
    })
  ).body;
}

/** A model call with up to two repairs, each under the api's own timeout. */
export const DESCRIBE_TIMEOUT_MS = 180_000;

/**
 * Compiles a description into the builder draft at `revision` (REQ-562). The workflow itself
 * doesn't change; a refusal comes back as `refusal` and writes nothing.
 */
export async function describeIntoDraft(
  client: ApiClient,
  workflowId: string,
  description: string,
  revision: number,
): Promise<DescribedDraftResponse | CompileRefusalResponse> {
  return (
    await client.request<DescribedDraftResponse | CompileRefusalResponse>(
      `/workflows/${seg(workflowId)}/builder/draft/compile`,
      {
        method: 'POST',
        body: { description },
        ifMatch: revision,
        timeoutMs: DESCRIBE_TIMEOUT_MS,
      },
    )
  ).body;
}

/**
 * Compiles a description into a new draft workflow (REQ-101, REQ-328). It is stored unpublished;
 * a refusal comes back as `refusal` and creates nothing.
 */
export async function compileWorkflow(
  client: ApiClient,
  description: string,
): Promise<CompileDraftResponse | CompileRefusalResponse> {
  return (
    await client.request<CompileDraftResponse | CompileRefusalResponse>('/workflows/compile', {
      method: 'POST',
      body: { description },
      timeoutMs: DESCRIBE_TIMEOUT_MS,
    })
  ).body;
}

/** Replaces the builder draft at `revision` (REQ-314); a `[Redacted]` secret keeps the draft's. */
export async function saveBuilderDraft(
  client: ApiClient,
  workflowId: string,
  definition: WorkflowDefinition,
  ui: WorkflowUi,
  revision: number,
): Promise<BuilderDraftResponse> {
  return (
    await client.request<BuilderDraftResponse>(`/workflows/${seg(workflowId)}/builder/draft`, {
      method: 'PUT',
      body: { definition, ui },
      ifMatch: revision,
    })
  ).body;
}

/** Makes the builder draft the workflow's definition (REQ-314); a published one goes to draft. */
export async function commitBuilderDraft(
  client: ApiClient,
  workflowId: string,
  revision: number,
): Promise<BuilderView> {
  return (
    await client.request<BuilderView>(`/workflows/${seg(workflowId)}/builder/draft/commit`, {
      method: 'POST',
      body: {},
      ifMatch: revision,
    })
  ).body;
}

export async function discardBuilderDraft(
  client: ApiClient,
  workflowId: string,
  revision: number,
): Promise<void> {
  await client.request<null>(`/workflows/${seg(workflowId)}/builder/draft`, {
    method: 'DELETE',
    ifMatch: revision,
  });
}

/** An open builder tab's heartbeat (REQ-330): who else is here and who holds the edit lock. */
export async function putBuilderPresence(
  client: ApiClient,
  workflowId: string,
): Promise<BuilderPresence> {
  return (
    await client.request<BuilderPresence>(`/workflows/${seg(workflowId)}/builder/presence`, {
      method: 'PUT',
    })
  ).body;
}

/** Takes or extends the soft edit lock; someone else's stays theirs unless `takeOver`. */
export async function putBuilderLock(
  client: ApiClient,
  workflowId: string,
  takeOver: boolean,
): Promise<BuilderPresence> {
  return (
    await client.request<BuilderPresence>(`/workflows/${seg(workflowId)}/builder/lock`, {
      method: 'PUT',
      body: takeOver ? { take_over: true } : {},
    })
  ).body;
}

/** The tab is closing: drop out of the list and let go of the lock. Outlives the page. */
export async function leaveBuilder(client: ApiClient, workflowId: string): Promise<void> {
  await client.request<null>(`/workflows/${seg(workflowId)}/builder/presence`, {
    method: 'DELETE',
    keepalive: true,
  });
}

/** Review threads on one step of the saved workflow, resolved ones included (REQ-331). */
export async function listStepComments(
  client: ApiClient,
  workflowId: string,
  nodeId: string,
  signal?: AbortSignal,
): Promise<StepThreadList> {
  return (
    await client.request<StepThreadList>(
      `/workflows/${seg(workflowId)}/comments?node_id=${encodeURIComponent(nodeId)}`,
      signal ? { signal } : {},
    )
  ).body;
}

/** Starts a thread on a step, or replies to one with `thread_id`; answers the whole thread. */
export async function addStepComment(
  client: ApiClient,
  workflowId: string,
  body: StepCommentCreateRequest,
): Promise<StepThread> {
  return (
    await client.request<StepThread>(`/workflows/${seg(workflowId)}/comments`, {
      method: 'POST',
      body,
    })
  ).body;
}

/** Resolves or reopens a thread. */
export async function setStepThreadResolved(
  client: ApiClient,
  workflowId: string,
  threadId: string,
  resolved: boolean,
): Promise<StepThread> {
  return (
    await client.request<StepThread>(
      `/workflows/${seg(workflowId)}/comments/${seg(threadId)}/${resolved ? 'resolve' : 'reopen'}`,
      { method: 'POST' },
    )
  ).body;
}

/** Publishes the stored draft as the next version (REQ-030, REQ-220). */
export async function publishWorkflow(client: ApiClient, workflowId: string): Promise<Workflow> {
  return (
    await client.request<Workflow>(`/workflows/${seg(workflowId)}/publish`, { method: 'POST' })
  ).body;
}

/** Publishes a version's definition again as the next version (REQ-221). */
export async function rollbackWorkflow(
  client: ApiClient,
  workflowId: string,
  version: number,
): Promise<Workflow> {
  return (
    await client.request<Workflow>(
      `/workflows/${seg(workflowId)}/versions/${String(version)}/rollback`,
      { method: 'POST' },
    )
  ).body;
}

export interface RunListParams {
  workflowId: string | null;
  cursor: string | null;
  /** Rows to ask for (the api's `limit`, 1 to 200); absent leaves the api's default page. */
  limit?: number;
  /** v2 filters (REQ-225, REQ-246); absent or empty ones aren't sent, so v1 calls are unchanged. */
  status?: readonly string[];
  trigger?: string | null;
  createdFrom?: string | null;
  idPrefix?: string | null;
  /** Production only (REQ-372): leave out runs someone acknowledged. */
  unacknowledged?: boolean;
  /** Production only (REQ-369): running runs with a step waiting to retry. */
  retrying?: boolean;
  /** Production only (REQ-227): finished runs that took at least this many ms. */
  minDurationMs?: number;
}

export async function listRuns(
  client: ApiClient,
  params: RunListParams,
  signal?: AbortSignal,
): Promise<RunList> {
  const query = new URLSearchParams();
  if (params.workflowId !== null) query.set('workflowId', params.workflowId);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.status !== undefined && params.status.length > 0) {
    query.set('status', params.status.join(','));
  }
  for (const key of ['trigger', 'createdFrom', 'idPrefix'] as const) {
    const value = params[key] ?? null;
    if (value !== null) query.set(key, value);
  }
  if (params.unacknowledged === true) query.set('unacknowledged', 'true');
  if (params.retrying === true) query.set('retrying', 'true');
  if (params.minDurationMs !== undefined) query.set('minDurationMs', String(params.minDurationMs));
  if (params.cursor !== null) query.set('cursor', params.cursor);
  const qs = query.toString();
  return (
    await client.request<RunList>(qs === '' ? '/runs' : `/runs?${qs}`, signal ? { signal } : {})
  ).body;
}

export async function getRun(client: ApiClient, runId: string, signal?: AbortSignal): Promise<Run> {
  return (await client.request<Run>(`/runs/${seg(runId)}`, signal ? { signal } : {})).body;
}

/** The version a run executes and the one serving now (REQ-374, production profile). */
export async function getRunVersion(
  client: ApiClient,
  runId: string,
  signal?: AbortSignal,
): Promise<RunVersion> {
  return (await client.request<RunVersion>(`/runs/${seg(runId)}/version`, signal ? { signal } : {}))
    .body;
}

/** A step's retry policy and each attempt's class and wait (REQ-386, production profile). */
export async function getStepRetries(
  client: ApiClient,
  runId: string,
  stepSeq: number,
  signal?: AbortSignal,
): Promise<StepRetries> {
  return (
    await client.request<StepRetries>(
      `/runs/${seg(runId)}/steps/${String(stepSeq)}/retries`,
      signal ? { signal } : {},
    )
  ).body;
}

export async function listPendingApprovals(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<ApprovalList> {
  return (await client.request<ApprovalList>('/approvals?status=pending', signal ? { signal } : {}))
    .body;
}

/** The inbox's page size (REQ-247); the api allows 1 to 200. */
export const APPROVAL_PAGE_SIZE = 50;

/**
 * One page of approvals (REQ-225, REQ-247): pending oldest first, anything else newest first.
 * A null status lists every status; `limit` asks for the paged reply.
 */
export async function listApprovalPage(
  client: ApiClient,
  status: ApprovalStatus | null,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<ApprovalPage> {
  const query = new URLSearchParams();
  if (status !== null) query.set('status', status);
  query.set('limit', String(APPROVAL_PAGE_SIZE));
  if (cursor !== null) query.set('cursor', cursor);
  return (
    await client.request<ApprovalPage>(`/approvals?${query.toString()}`, signal ? { signal } : {})
  ).body;
}

/** One approval as the list shows it, 404 when unknown (REQ-227). */
export async function getApproval(
  client: ApiClient,
  approvalId: string,
  signal?: AbortSignal,
): Promise<Approval> {
  return (await client.request<Approval>(`/approvals/${seg(approvalId)}`, signal ? { signal } : {}))
    .body;
}

/** Pending gates with their deadlines and pinned policy (REQ-489, production). */
export async function getApprovalSla(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<ApprovalSlaResponse> {
  return (await client.request<ApprovalSlaResponse>('/approvals/sla', signal ? { signal } : {}))
    .body;
}

/** Per-workflow time to decision over the last 30 days (REQ-489, production). */
export async function getApprovalStats(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<ApprovalStatsResponse> {
  return (await client.request<ApprovalStatsResponse>('/approvals/stats', signal ? { signal } : {}))
    .body;
}

export type Decision = 'approve' | 'reject';

/**
 * Without a comment, no body: v1's decision routes take none (NoBody). A comment is sent as
 * `{comment}`, which only the production profile accepts (REQ-214); only a signed-in session
 * sends one, and sessions exist only under production. The context hash goes back only when the
 * api served one (REQ-383), so graded and a flag that's off never see the header.
 */
export async function decideApproval(
  client: ApiClient,
  approvalId: string,
  decision: Decision,
  comment?: string,
  contextSha256?: string,
): Promise<DecisionResponse> {
  return (
    await client.request<DecisionResponse>(`/approvals/${seg(approvalId)}/${decision}`, {
      method: 'POST',
      ...(comment === undefined ? {} : { body: { comment } }),
      ...(contextSha256 === undefined ? {} : { contextSha256 }),
    })
  ).body;
}

/** A run's approval receipt chain, oldest first (REQ-383, production with the flag). */
export async function getApprovalReceipts(
  client: ApiClient,
  runId: string,
  signal?: AbortSignal,
): Promise<ApprovalReceiptChain> {
  return (
    await client.request<ApprovalReceiptChain>(
      `/runs/${seg(runId)}/approval-receipts`,
      signal ? { signal } : {},
    )
  ).body;
}

/** Why a due run isn't being claimed (REQ-382); production with RELAY_CONCURRENCY_KEYS only. */
export async function getRunWaitReason(
  client: ApiClient,
  runId: string,
  signal?: AbortSignal,
): Promise<RunWaitReason> {
  return (
    await client.request<RunWaitReason>(`/runs/${seg(runId)}/wait-reason`, signal ? { signal } : {})
  ).body;
}

/** The run without step payloads (REQ-227): its trigger input and where it stands. */
export async function getRunSummary(
  client: ApiClient,
  runId: string,
  signal?: AbortSignal,
): Promise<RunOverview> {
  return (
    await client.request<RunOverview>(`/runs/${seg(runId)}?steps=summary`, signal ? { signal } : {})
  ).body;
}

/** One step in full, input and output included (REQ-227). */
export async function getRunStep(
  client: ApiClient,
  runId: string,
  stepSeq: number,
  signal?: AbortSignal,
): Promise<Step> {
  return (
    await client.request<Step>(
      `/runs/${seg(runId)}/steps/${String(stepSeq)}`,
      signal ? { signal } : {},
    )
  ).body;
}

/**
 * Starts a run with this input (REQ-006, REQ-251). The key makes a retried click start one run
 * where the api honours keys (production with RELAY_TRIGGER_IDEMPOTENCY); elsewhere it's ignored.
 */
export async function triggerWorkflow(
  client: ApiClient,
  workflowId: string,
  input: Record<string, unknown>,
  idempotencyKey: string,
): Promise<TriggerResponse> {
  return (
    await client.request<TriggerResponse>(`/workflows/${seg(workflowId)}/trigger`, {
      method: 'POST',
      body: { input },
      idempotencyKey,
    })
  ).body;
}

export async function getRerunPreview(
  client: ApiClient,
  runId: string,
  signal?: AbortSignal,
): Promise<RerunPreview> {
  return (
    await client.request<RerunPreview>(
      `/runs/${seg(runId)}/rerun/preview`,
      signal ? { signal } : {},
    )
  ).body;
}

/** Starts a finished run again as a new run (REQ-230, D-326); the body carries the confirm. */
export async function rerunRun(
  client: ApiClient,
  runId: string,
  request: Omit<RerunRequest, 'confirm'>,
): Promise<RerunResponse> {
  const body: RerunRequest = { confirm: true, ...request };
  return (
    await client.request<RerunResponse>(`/runs/${seg(runId)}/rerun`, { method: 'POST', body })
  ).body;
}

/** 200 when the api ended the run itself, 202 when a worker will (SAD 9h, REQ-035). */
export async function cancelRun(
  client: ApiClient,
  runId: string,
): Promise<ApiResponse<CancelResponse>> {
  return client.request<CancelResponse>(`/runs/${seg(runId)}/cancel`, { method: 'POST' });
}

/** Marks a finished run as seen, so it leaves the attention list (REQ-372, production only). */
export async function acknowledgeRun(
  client: ApiClient,
  runId: string,
): Promise<RunAcknowledgement> {
  return (
    await client.request<RunAcknowledgement>(`/runs/${seg(runId)}/acknowledge`, { method: 'POST' })
  ).body;
}

/**
 * Runs a definition on the simulator (REQ-333) and returns its events in order, ending with
 * `end`. Nothing is stored or sent, so the builder's test panel calls it freely (REQ-335).
 */
export async function simulate(
  client: ApiClient,
  body: SimulateRequest,
  signal?: AbortSignal,
): Promise<SimulationEvent[]> {
  const res = await client.request<SimulationEvent[]>('/sandbox/simulate', {
    method: 'POST',
    body,
    ndjson: true,
    ...(signal ? { signal } : {}),
  });
  return res.body;
}

/**
 * The same simulation with each `ai` step on the real model through its gateway route
 * (REQ-338): `POST /sandbox/simulate/live`, a signed-in editor's only, so it never sends a token.
 * Every call costs money, at most 10 a simulation.
 */
export async function simulateLive(
  client: ApiClient,
  body: SimulateRequest,
  signal?: AbortSignal,
): Promise<SimulationEvent[]> {
  const res = await client.request<SimulationEvent[]>('/sandbox/simulate/live', {
    method: 'POST',
    body,
    ndjson: true,
    cookieOnly: true,
    ...(signal ? { signal } : {}),
  });
  return res.body;
}

/** A workflow's live trigger samples and pins, without data (REQ-334); production only. */
export async function listSamples(
  client: ApiClient,
  workflowId: string,
  signal?: AbortSignal,
): Promise<SampleList> {
  return (
    await client.request<SampleList>(
      `/workflows/${seg(workflowId)}/samples`,
      signal ? { signal } : {},
    )
  ).body;
}

/** One sample or pin with its data; takes `runs:read`, since samples copy run inputs. */
export async function getSample(
  client: ApiClient,
  workflowId: string,
  sampleId: string,
  signal?: AbortSignal,
): Promise<Sample> {
  return (
    await client.request<Sample>(
      `/workflows/${seg(workflowId)}/samples/${seg(sampleId)}`,
      signal ? { signal } : {},
    )
  ).body;
}

/**
 * A sample's data as parsed, plus the whole body as the api sent it (big integers intact) when it
 * was kept. The caller cuts `data` out of the body, so the JSON walker stays out of the first load.
 */
export async function getSampleDataText(
  client: ApiClient,
  workflowId: string,
  sampleId: string,
): Promise<{ body: string | null; data: Record<string, unknown> }> {
  const res = await client.request<Sample>(
    `/workflows/${seg(workflowId)}/samples/${seg(sampleId)}`,
  );
  return { body: res.raw ?? null, data: res.body.data };
}

export async function createSample(
  client: ApiClient,
  workflowId: string,
  body: SampleCreateRequest,
  signal?: AbortSignal,
): Promise<Sample> {
  return (
    await client.request<Sample>(`/workflows/${seg(workflowId)}/samples`, {
      method: 'POST',
      body,
      ...(signal ? { signal } : {}),
    })
  ).body;
}

/** Opens a single-use, ten-minute capture address (REQ-336); its token is in this answer only. */
export async function openSampleCapture(
  client: ApiClient,
  workflowId: string,
  body: SampleCaptureCreateRequest,
): Promise<SampleCaptureOpened> {
  return (
    await client.request<SampleCaptureOpened>(`/workflows/${seg(workflowId)}/sample-captures`, {
      method: 'POST',
      body,
    })
  ).body;
}

/** A capture session's status: waiting, captured (with its sample) or expired. */
export async function getSampleCapture(
  client: ApiClient,
  workflowId: string,
  captureId: string,
  signal?: AbortSignal,
): Promise<SampleCapture> {
  return (
    await client.request<SampleCapture>(
      `/workflows/${seg(workflowId)}/sample-captures/${seg(captureId)}`,
      signal ? { signal } : {},
    )
  ).body;
}

/** Sets or clears a step's pinned output, which only tests read (REQ-334). */
export async function putPin(
  client: ApiClient,
  workflowId: string,
  nodeId: string,
  data: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<void> {
  await client.request<Sample>(`/workflows/${seg(workflowId)}/pins/${seg(nodeId)}`, {
    method: 'PUT',
    body: { data },
    ...(signal ? { signal } : {}),
  });
}

export async function deletePin(
  client: ApiClient,
  workflowId: string,
  nodeId: string,
  signal?: AbortSignal,
): Promise<void> {
  await client.request<undefined>(`/workflows/${seg(workflowId)}/pins/${seg(nodeId)}`, {
    method: 'DELETE',
    ...(signal ? { signal } : {}),
  });
}

/** A workflow's saved test cases, by name (REQ-337); production only. */
export async function listTestCases(
  client: ApiClient,
  workflowId: string,
  signal?: AbortSignal,
): Promise<TestCaseList> {
  return (
    await client.request<TestCaseList>(
      `/workflows/${seg(workflowId)}/test-cases`,
      signal ? { signal } : {},
    )
  ).body;
}

export async function putTestCase(
  client: ApiClient,
  workflowId: string,
  name: string,
  body: TestCaseWrite,
): Promise<TestCase> {
  return (
    await client.request<TestCase>(`/workflows/${seg(workflowId)}/test-cases/${seg(name)}`, {
      method: 'PUT',
      body,
    })
  ).body;
}

export async function deleteTestCase(
  client: ApiClient,
  workflowId: string,
  name: string,
): Promise<void> {
  await client.request<undefined>(`/workflows/${seg(workflowId)}/test-cases/${seg(name)}`, {
    method: 'DELETE',
  });
}

// The api simulates up to 20 cases one after another, so one call can outlast the usual 10 s.
export const TEST_RUN_TIMEOUT_MS = 60_000;

/** Simulates every saved case against the stored definition; nothing is sent or stored. */
export async function runTestCases(
  client: ApiClient,
  workflowId: string,
): Promise<TestCaseRunResponse> {
  return (
    await client.request<TestCaseRunResponse>(`/workflows/${seg(workflowId)}/test-cases/run`, {
      method: 'POST',
      timeoutMs: TEST_RUN_TIMEOUT_MS,
    })
  ).body;
}

/** The api's profile and flags (REQ-201); the shell shows the profile as its environment badge. */
export function getFlags(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<ApiResponse<FlagsResponse>> {
  return client.request<FlagsResponse>('/ops/flags', signal ? { signal } : {});
}

/** Run counts for a created-time window (REQ-226): the runs list's facet counts (REQ-246). */
export async function getStats(
  client: ApiClient,
  from: string,
  signal?: AbortSignal,
  bucket?: 'hour' | 'day',
  to?: string,
): Promise<Stats> {
  // No bucket means the api's hourly default, as the runs list's facet counts ask (REQ-246).
  const qs = new URLSearchParams({
    from,
    ...(to === undefined ? {} : { to }),
    ...(bucket === undefined ? {} : { bucket }),
  }).toString();
  return (await client.request<Stats>(`/stats?${qs}`, signal ? { signal } : {})).body;
}

/** The audit filters the api takes (REQ-215b); a null or absent one isn't sent. */
export interface AuditQuery {
  from?: string | null;
  area?: string | null;
  outcome?: string | null;
  channel?: string | null;
  actorType?: string | null;
  targetType?: string | null;
  targetId?: string | null;
}

const AUDIT_KEYS = [
  'from',
  'area',
  'outcome',
  'channel',
  'actorType',
  'targetType',
  'targetId',
] as const;

function auditParams(query: AuditQuery): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of AUDIT_KEYS) {
    const value = query[key] ?? null;
    if (value !== null) params.set(key, value);
  }
  return params;
}

/** One page of audit events, newest first (REQ-215b, REQ-257). */
export async function listAuditEvents(
  client: ApiClient,
  query: AuditQuery,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<AuditEventList> {
  const params = auditParams(query);
  if (cursor !== null) params.set('cursor', cursor);
  const qs = params.toString();
  const path = qs === '' ? '/audit-events' : `/audit-events?${qs}`;
  return (await client.request<AuditEventList>(path, signal ? { signal } : {})).body;
}

/** In production, audit:read is workspace-wide and requires an owner or admin session. */
export async function canReadWorkspaceAudit(
  client: ApiClient,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    // Only the authorization result matters. Request the smallest page and discard its body.
    await client.request<unknown>('/audit-events?limit=1', { signal });
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 403 && error.code === 'forbidden')
      return false;
    throw error;
  }
}

/** The org audit takes the same filters plus an optional workspace (REQ-735). */
export interface OrgAuditQuery extends AuditQuery {
  workspaceId?: string | null;
}

function orgAuditParams(query: OrgAuditQuery): URLSearchParams {
  const params = auditParams(query);
  if (query.workspaceId != null) params.set('workspaceId', query.workspaceId);
  return params;
}

/** One page of the org's audit events across its workspaces, newest first (REQ-735). */
export async function listOrgAuditEvents(
  client: ApiClient,
  query: OrgAuditQuery,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<OrgAuditEventList> {
  const params = orgAuditParams(query);
  if (cursor !== null) params.set('cursor', cursor);
  const qs = params.toString();
  const path = qs === '' ? '/org/audit-events' : `/org/audit-events?${qs}`;
  return (await client.request<OrgAuditEventList>(path, signal ? { signal } : {})).body;
}

/** The org export's address for a plain link, with the same filters as the list (REQ-735). */
export function orgAuditExportHref(query: OrgAuditQuery, format: 'csv' | 'jsonl'): string {
  const params = orgAuditParams(query);
  params.set('format', format);
  return `/org/audit-events/export?${params.toString()}`;
}

/** The hash chain's check over events since `from`, or the whole chain (REQ-215b, REQ-257). */
export async function verifyAuditChain(
  client: ApiClient,
  from: string | null,
  signal?: AbortSignal,
): Promise<AuditVerifyResult> {
  const qs = from === null ? '' : `?${new URLSearchParams({ from }).toString()}`;
  return (
    await client.request<AuditVerifyResult>(`/audit-events/verify${qs}`, signal ? { signal } : {})
  ).body;
}

/**
 * The export's address for a plain link: the browser downloads it with the session cookie,
 * and the api records the export itself (REQ-215b).
 */
export function auditExportHref(query: AuditQuery, format: 'csv' | 'jsonl'): string {
  const params = auditParams(query);
  params.set('format', format);
  return `/audit-events/export?${params.toString()}`;
}

export async function listApiKeys(client: ApiClient, signal: AbortSignal): Promise<ApiKey[]> {
  return (await client.request<ApiKeyList>('/api-keys', { signal })).body.api_keys;
}

export async function createApiKey(
  client: ApiClient,
  body: CreateApiKeyRequest,
): Promise<CreatedApiKey> {
  return (await client.request<CreatedApiKey>('/api-keys', { method: 'POST', body })).body;
}

export async function revokeApiKey(client: ApiClient, id: string): Promise<ApiKey> {
  return (await client.request<ApiKey>(`/api-keys/${seg(id)}/revoke`, { method: 'POST' })).body;
}

export async function listSecrets(
  client: ApiClient,
  signal: AbortSignal,
): Promise<SecretSummary[]> {
  return (await client.request<SecretList>('/secrets', { signal })).body.secrets;
}

export async function getSecret(
  client: ApiClient,
  name: string,
  signal: AbortSignal,
): Promise<Secret> {
  return (await client.request<Secret>(`/secrets/${seg(name)}`, { signal })).body;
}

export async function putSecret(
  client: ApiClient,
  name: string,
  body: PutSecretRequest,
): Promise<void> {
  await client.request<SecretVersion>(`/secrets/${seg(name)}`, { method: 'PUT', body });
}

/** Each tenant's bindings on a workflow (REQ-384); names only. */
export async function listSecretBindings(
  client: ApiClient,
  workflowId: string,
  signal: AbortSignal,
): Promise<TenantSecretBindings[]> {
  return (
    await client.request<SecretBindingList>(`/workflows/${seg(workflowId)}/secret-bindings`, {
      signal,
    })
  ).body.tenants;
}

/** Replaces one tenant's whole map; an empty map removes it (REQ-384). Answers every tenant. */
export async function putSecretBindings(
  client: ApiClient,
  workflowId: string,
  tenant: string,
  body: PutSecretBindingsRequest,
): Promise<TenantSecretBindings[]> {
  return (
    await client.request<SecretBindingList>(
      `/workflows/${seg(workflowId)}/secret-bindings/${seg(tenant)}`,
      { method: 'PUT', body },
    )
  ).body.tenants;
}

export async function revokeSecretVersion(
  client: ApiClient,
  name: string,
  version: number,
): Promise<void> {
  await client.request<SecretVersion>(`/secrets/${seg(name)}/versions/${String(version)}/revoke`, {
    method: 'POST',
  });
}

export async function listPublishedTriggers(
  client: ApiClient,
  signal: AbortSignal,
): Promise<DiscoveredWorkflow[]> {
  const workflows: DiscoveredWorkflow[] = [];
  let cursor: string | null = null;
  // The catalog reads the serving version. A workflow's ordinary detail can show an unpublished draft.
  do {
    const query = new URLSearchParams({ limit: String(WORKFLOW_PAGE_SIZE) });
    if (cursor !== null) query.set('cursor', cursor);
    const page: DiscoveryPage = (
      await client.request<DiscoveryPage>(`/catalog/workflows?${query.toString()}`, { signal })
    ).body;
    workflows.push(
      ...page.workflows.filter(
        ({ trigger }) => trigger.type === 'schedule' || trigger.type === 'webhook',
      ),
    );
    cursor = page.next_cursor;
  } while (cursor !== null);
  return workflows;
}

export async function getSchedule(
  client: ApiClient,
  id: string,
  signal: AbortSignal,
): Promise<Schedule> {
  return (await client.request<Schedule>(`/workflows/${seg(id)}/schedule`, { signal })).body;
}

export async function changeSchedule(
  client: ApiClient,
  id: string,
  action: 'pause' | 'resume',
): Promise<Schedule> {
  return (
    await client.request<Schedule>(`/workflows/${seg(id)}/schedule/${action}`, { method: 'POST' })
  ).body;
}

export async function listWebhooks(client: ApiClient, signal: AbortSignal): Promise<Webhook[]> {
  return (await client.request<WebhookList>('/webhooks', { signal })).body.webhooks;
}

/** Where Relay's Teams bot is installed; null when Teams approvals are off, a 404 (REQ-462). */
export async function listTeamsConversations(
  client: ApiClient,
  signal: AbortSignal,
): Promise<TeamsConversation[] | null> {
  try {
    return (await client.request<TeamsConversationList>('/teams/conversations', { signal })).body
      .conversations;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function createWebhook(
  client: ApiClient,
  body: CreateWebhookRequest,
): Promise<WebhookWithSecret> {
  return (await client.request<WebhookWithSecret>('/webhooks', { method: 'POST', body })).body;
}

export async function updateWebhook(
  client: ApiClient,
  id: string,
  body: UpdateWebhookRequest,
): Promise<void> {
  await client.request<Webhook>(`/webhooks/${seg(id)}`, { method: 'PATCH', body });
}

export async function deleteWebhook(client: ApiClient, id: string): Promise<void> {
  await client.request<undefined>(`/webhooks/${seg(id)}`, { method: 'DELETE' });
}

export async function rotateWebhookSecret(
  client: ApiClient,
  id: string,
): Promise<WebhookWithSecret> {
  return (
    await client.request<WebhookWithSecret>(`/webhooks/${seg(id)}/rotate-secret`, {
      method: 'POST',
    })
  ).body;
}

export async function listWebhookDeliveries(
  client: ApiClient,
  id: string,
  state: WebhookDelivery['state'] | '',
  signal: AbortSignal,
): Promise<WebhookDelivery[]> {
  const query = new URLSearchParams({ limit: '100' });
  if (state !== '') query.set('state', state);
  return (
    await client.request<WebhookDeliveryList>(
      `/webhooks/${seg(id)}/deliveries?${query.toString()}`,
      { signal },
    )
  ).body.deliveries;
}

export async function testWebhook(client: ApiClient, id: string): Promise<void> {
  await client.request<WebhookDelivery>(`/webhooks/${seg(id)}/test`, { method: 'POST' });
}

export async function redeliverWebhook(
  client: ApiClient,
  id: string,
  deliveryId: string,
): Promise<void> {
  await client.request<WebhookDelivery>(
    `/webhooks/${seg(id)}/deliveries/${seg(deliveryId)}/redeliver`,
    { method: 'POST' },
  );
}

// Projects are session-only routes (REQ-448, REQ-451), so these never send a bearer token.
export async function listProjects(client: ApiClient, signal: AbortSignal): Promise<Project[]> {
  return (await client.request<Projects>('/projects', { signal, cookieOnly: true })).body.projects;
}

export async function createProject(client: ApiClient, body: ProjectCreate): Promise<Project> {
  return (await client.request<Project>('/projects', { method: 'POST', body, cookieOnly: true }))
    .body;
}

export async function updateProject(
  client: ApiClient,
  id: string,
  body: ProjectUpdate,
): Promise<Project> {
  return (
    await client.request<Project>(`/projects/${seg(id)}`, {
      method: 'PATCH',
      body,
      cookieOnly: true,
    })
  ).body;
}

export async function deleteProject(client: ApiClient, id: string): Promise<void> {
  await client.request<undefined>(`/projects/${seg(id)}`, { method: 'DELETE', cookieOnly: true });
}

export async function listProjectGrants(
  client: ApiClient,
  projectId: string,
  signal: AbortSignal,
): Promise<ProjectGrant[]> {
  return (
    await client.request<ProjectGrants>(`/projects/${seg(projectId)}/grants`, {
      signal,
      cookieOnly: true,
    })
  ).body.grants;
}

export async function setProjectGrant(
  client: ApiClient,
  projectId: string,
  userId: string,
  role: ProjectGrantRole,
): Promise<ProjectGrant> {
  return (
    await client.request<ProjectGrant>(`/projects/${seg(projectId)}/grants/${seg(userId)}`, {
      method: 'PUT',
      body: { role },
      cookieOnly: true,
    })
  ).body;
}

export async function removeProjectGrant(
  client: ApiClient,
  projectId: string,
  userId: string,
): Promise<void> {
  await client.request<undefined>(`/projects/${seg(projectId)}/grants/${seg(userId)}`, {
    method: 'DELETE',
    cookieOnly: true,
  });
}

/** The example workflows loaded in this workspace (REQ-346, production with the flag). */
export async function listExamples(client: ApiClient, signal?: AbortSignal): Promise<ExampleList> {
  return (await client.request<ExampleList>('/examples', signal ? { signal } : {})).body;
}

/** Loads the showcase templates as example drafts; a second call adds nothing (REQ-346). */
export async function loadExamples(client: ApiClient): Promise<ExampleLoadResponse> {
  return (await client.request<ExampleLoadResponse>('/examples', { method: 'POST' })).body;
}

/** Removes every example still untouched; the rest come back with a reason (REQ-346). */
export async function removeExamples(client: ApiClient): Promise<ExampleRemoveResponse> {
  return (await client.request<ExampleRemoveResponse>('/examples', { method: 'DELETE' })).body;
}
