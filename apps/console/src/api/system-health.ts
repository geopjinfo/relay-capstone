import type { SystemHealth } from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

/**
 * System health (REQ-375, REQ-433), for an owner or admin session. Its own module, so it loads
 * with Admin's lazy chunk rather than the first load.
 */
export async function getSystemHealth(
  client: ApiClient,
  signal: AbortSignal,
): Promise<SystemHealth> {
  return (await client.request<SystemHealth>('/ops/health', { signal, cookieOnly: true })).body;
}
