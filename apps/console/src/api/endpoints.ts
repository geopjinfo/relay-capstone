import type {
  ApprovalList,
  FlagsResponse,
  CancelResponse,
  DecisionResponse,
  Run,
  RunList,
  Stats,
  Workflow,
  WorkflowList,
} from '@relay/contract';
import type { ApiClient, ApiResponse } from './api-fetch.js';

// One function per route, so paths are spelled once and pages never build URLs (REQ-042).
const seg = encodeURIComponent;

export async function listWorkflows(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<WorkflowList> {
  return (await client.request<WorkflowList>('/workflows', signal ? { signal } : {})).body;
}

export async function getWorkflow(
  client: ApiClient,
  workflowId: string,
  signal?: AbortSignal,
): Promise<Workflow> {
  return (await client.request<Workflow>(`/workflows/${seg(workflowId)}`, signal ? { signal } : {}))
    .body;
}

export interface RunListParams {
  workflowId: string | null;
  cursor: string | null;
  /** v2 filters (REQ-225, REQ-246); absent or empty ones aren't sent, so v1 calls are unchanged. */
  status?: readonly string[];
  trigger?: string | null;
  createdFrom?: string | null;
  idPrefix?: string | null;
}

export async function listRuns(
  client: ApiClient,
  params: RunListParams,
  signal?: AbortSignal,
): Promise<RunList> {
  const query = new URLSearchParams();
  if (params.workflowId !== null) query.set('workflowId', params.workflowId);
  if (params.status !== undefined && params.status.length > 0) {
    query.set('status', params.status.join(','));
  }
  for (const key of ['trigger', 'createdFrom', 'idPrefix'] as const) {
    const value = params[key] ?? null;
    if (value !== null) query.set(key, value);
  }
  if (params.cursor !== null) query.set('cursor', params.cursor);
  const qs = query.toString();
  return (
    await client.request<RunList>(qs === '' ? '/runs' : `/runs?${qs}`, signal ? { signal } : {})
  ).body;
}

export async function getRun(client: ApiClient, runId: string, signal?: AbortSignal): Promise<Run> {
  return (await client.request<Run>(`/runs/${seg(runId)}`, signal ? { signal } : {})).body;
}

export async function listPendingApprovals(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<ApprovalList> {
  return (await client.request<ApprovalList>('/approvals?status=pending', signal ? { signal } : {}))
    .body;
}

export type Decision = 'approve' | 'reject';

/** No body: the contract's decision routes take none (NoBody). */
export async function decideApproval(
  client: ApiClient,
  approvalId: string,
  decision: Decision,
): Promise<DecisionResponse> {
  return (
    await client.request<DecisionResponse>(`/approvals/${seg(approvalId)}/${decision}`, {
      method: 'POST',
    })
  ).body;
}

/** 200 when the api ended the run itself, 202 when a worker will (SAD 9h, REQ-035). */
export async function cancelRun(
  client: ApiClient,
  runId: string,
): Promise<ApiResponse<CancelResponse>> {
  return client.request<CancelResponse>(`/runs/${seg(runId)}/cancel`, { method: 'POST' });
}

/** The api's profile and flags (REQ-201); the shell shows the profile as its environment badge. */
export async function getFlags(client: ApiClient, signal?: AbortSignal): Promise<FlagsResponse> {
  return (await client.request<FlagsResponse>('/ops/flags', signal ? { signal } : {})).body;
}

/** Run counts for a created-time window (REQ-226): the runs list's facet counts (REQ-246). */
export async function getStats(
  client: ApiClient,
  from: string,
  signal?: AbortSignal,
): Promise<Stats> {
  const qs = new URLSearchParams({ from }).toString();
  return (await client.request<Stats>(`/stats?${qs}`, signal ? { signal } : {})).body;
}
