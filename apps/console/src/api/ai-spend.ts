import type { AiSpend } from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

/**
 * AI spend over one window from the cost ledger (REQ-281), for the usage page and the run page's
 * cost line (REQ-418). Both are a signed-in session's only, so it never sends a bearer token.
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
