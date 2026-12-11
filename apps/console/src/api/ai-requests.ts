import type {
  AiCapture,
  AiCaptureChange,
  AiCaptureUpdate,
  AiRequestContent,
  AiRequestList,
} from '@relay/contract';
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

/** Whether the gateway keeps prompt and answer text, and for how long (REQ-424). */
export async function getAiCapture(client: ApiClient, signal: AbortSignal): Promise<AiCapture> {
  return (await client.request<AiCapture>('/ai/capture', { signal, cookieOnly: true })).body;
}

/** Turns capture on or off or changes its retention; the api audits each change (REQ-424). */
export async function setAiCapture(
  client: ApiClient,
  change: AiCaptureUpdate,
): Promise<AiCaptureChange> {
  return (
    await client.request<AiCaptureChange>('/ai/capture', {
      method: 'PUT',
      body: change,
      cookieOnly: true,
    })
  ).body;
}

/**
 * One call's stored prompt and answer (REQ-424). A plain call, never a cached query: every read
 * is an audit event, and the text should live only as long as the row that shows it.
 */
export async function getAiRequestContent(
  client: ApiClient,
  requestId: string,
  signal: AbortSignal,
): Promise<AiRequestContent> {
  const path = `/ai/requests/${encodeURIComponent(requestId)}/content`;
  return (await client.request<AiRequestContent>(path, { signal, cookieOnly: true })).body;
}
