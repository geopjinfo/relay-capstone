import type { AccessPolicy, AccessPolicyWrite, MyOrgs, OrgUsage } from '@relay/contract';
import { ApiError, type ApiClient } from './api-fetch.js';

/** A 404 means this api has no v3 org routes yet; the pages say so instead of failing. */
async function orNull<T>(call: Promise<{ body: T }>): Promise<T | null> {
  try {
    return (await call).body;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function getMyOrgs(client: ApiClient, signal: AbortSignal): Promise<MyOrgs | null> {
  return orNull(client.request<MyOrgs>('/me/orgs', { signal }));
}

export function getOrgUsage(
  client: ApiClient,
  orgSlug: string,
  signal: AbortSignal,
): Promise<OrgUsage | null> {
  return orNull(client.request<OrgUsage>(`/orgs/${encodeURIComponent(orgSlug)}/usage`, { signal }));
}

/** Single mode's install-wide policy (REQ-729); multi mode reads the org's instead. */
export function getAccessPolicy(
  client: ApiClient,
  signal: AbortSignal,
): Promise<AccessPolicy | null> {
  return orNull(client.request<AccessPolicy>('/settings/access', { signal }));
}

export async function putAccessPolicy(
  client: ApiClient,
  write: AccessPolicyWrite,
): Promise<AccessPolicy> {
  const init = { method: 'PUT', body: write } as const;
  return (await client.request<AccessPolicy>('/settings/access', init)).body;
}
