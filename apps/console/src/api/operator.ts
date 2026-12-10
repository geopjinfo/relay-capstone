import type {
  OperatorLimitsOverride,
  OperatorOrgDetail,
  OperatorOrgList,
  SupportGrantHistory,
  SupportRunDetail,
  SupportRunList,
  SupportWorkflowList,
} from '@relay/contract';
import { ApiError, type ApiClient } from './api-fetch.js';

// The platform operator's routes (REQ-780, REQ-781). The api answers 404 to anyone who isn't an
// operator, and to a support read without an active grant, exactly as for a missing route.

const orgPath = (orgId: string, rest = ''): string =>
  `/operator/orgs/${encodeURIComponent(orgId)}${rest}`;

export async function getOperatorOrgs(
  client: ApiClient,
  cursor: string | null,
  signal: AbortSignal,
): Promise<OperatorOrgList> {
  const query = new URLSearchParams({ limit: '50' });
  if (cursor !== null) query.set('cursor', cursor);
  const path = `/operator/orgs?${query.toString()}`;
  return (await client.request<OperatorOrgList>(path, { signal })).body;
}

export async function getOperatorOrg(
  client: ApiClient,
  orgId: string,
  signal: AbortSignal,
): Promise<OperatorOrgDetail> {
  return (await client.request<OperatorOrgDetail>(orgPath(orgId), { signal })).body;
}

/** The org's support grants, newest first (the api's default of 50). */
export async function getGrantHistory(
  client: ApiClient,
  orgId: string,
  signal: AbortSignal,
): Promise<SupportGrantHistory> {
  const path = orgPath(orgId, '/support/grants');
  return (await client.request<SupportGrantHistory>(path, { signal })).body;
}

/** Replaces the whole override; null clears it. */
export async function putOperatorLimits(
  client: ApiClient,
  orgId: string,
  limits: OperatorLimitsOverride | null,
): Promise<OperatorOrgDetail> {
  const init = { method: 'PUT', body: { limits } } as const;
  return (await client.request<OperatorOrgDetail>(orgPath(orgId, '/limits'), init)).body;
}

export async function suspendOrg(
  client: ApiClient,
  orgId: string,
  reason: string,
): Promise<OperatorOrgDetail> {
  const init = { method: 'POST', body: { reason } } as const;
  return (await client.request<OperatorOrgDetail>(orgPath(orgId, '/suspend'), init)).body;
}

export async function unsuspendOrg(client: ApiClient, orgId: string): Promise<OperatorOrgDetail> {
  const init = { method: 'POST' } as const;
  return (await client.request<OperatorOrgDetail>(orgPath(orgId, '/unsuspend'), init)).body;
}

/** A support read: null when the org has no active grant (the api's 404). */
async function underGrant<T>(call: Promise<{ body: T }>): Promise<T | null> {
  try {
    return (await call).body;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function getSupportWorkflows(
  client: ApiClient,
  orgId: string,
  signal: AbortSignal,
): Promise<SupportWorkflowList | null> {
  return underGrant(
    client.request<SupportWorkflowList>(orgPath(orgId, '/support/workflows'), { signal }),
  );
}

export function getSupportRuns(
  client: ApiClient,
  orgId: string,
  signal: AbortSignal,
): Promise<SupportRunList | null> {
  return underGrant(client.request<SupportRunList>(orgPath(orgId, '/support/runs'), { signal }));
}

export function getSupportRun(
  client: ApiClient,
  orgId: string,
  workspaceId: string,
  runId: string,
  signal: AbortSignal,
): Promise<SupportRunDetail | null> {
  const rest = `/support/workspaces/${encodeURIComponent(workspaceId)}/runs/${encodeURIComponent(runId)}`;
  return underGrant(client.request<SupportRunDetail>(orgPath(orgId, rest), { signal }));
}
