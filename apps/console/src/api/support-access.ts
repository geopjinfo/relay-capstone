import type { SupportGrant, SupportGrantList } from '@relay/contract';
import { ApiError, type ApiClient } from './api-fetch.js';

/** The org's active support grants (REQ-781); null when this api has no support access routes. */
export async function getSupportGrants(
  client: ApiClient,
  signal: AbortSignal,
): Promise<SupportGrantList | null> {
  try {
    return (await client.request<SupportGrantList>('/support-access', { signal })).body;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function grantSupportAccess(client: ApiClient, hours: number): Promise<SupportGrant> {
  const init = { method: 'POST', body: { hours } } as const;
  return (await client.request<SupportGrant>('/support-access', init)).body;
}

export async function revokeSupportAccess(client: ApiClient, grantId: string): Promise<void> {
  const path = `/support-access/${encodeURIComponent(grantId)}/revoke`;
  await client.request(path, { method: 'POST' });
}
