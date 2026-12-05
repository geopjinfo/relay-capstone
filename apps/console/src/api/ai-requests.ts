import type { AiRequestList } from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

/**
 * One page of the AI gateway's calls, newest first (REQ-419). Its own module, so it loads with
 * the page's lazy chunk. The page is a signed-in session's only, so it never sends a stored
 * bearer token.
 */
export async function listAiRequests(
  client: ApiClient,
  params: URLSearchParams,
  cursor: string | null,
  signal: AbortSignal,
): Promise<AiRequestList> {
  const query = new URLSearchParams(params);
  if (cursor !== null) query.set('cursor', cursor);
  const qs = query.toString();
  const path = qs === '' ? '/ai/requests' : `/ai/requests?${qs}`;
  return (await client.request<AiRequestList>(path, { signal, cookieOnly: true })).body;
}
