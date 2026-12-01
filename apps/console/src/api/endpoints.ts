import type {
  ApprovalList,
  AuditEventList,
  AuditVerifyResult,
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
