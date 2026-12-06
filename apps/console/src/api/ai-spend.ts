import type { AiSpend } from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

/**
 * AI spend over one window from the cost ledger (REQ-281), for the usage page (REQ-418). Its own
 * module so it loads with the page's lazy chunk; the page is a signed-in session's only.
 */
export async function getAiSpend(
  client: ApiClient,
  params: URLSearchParams,
  signal: AbortSignal,
): Promise<AiSpend> {
  const qs = params.toString();
  const path = qs === '' ? '/stats/ai-spend' : `/stats/ai-spend?${qs}`;
  return (await client.request<AiSpend>(path, { signal, cookieOnly: true })).body;
}
