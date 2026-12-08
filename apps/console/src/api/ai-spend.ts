import type {
  AiSpend,
  AiSpendAnomalies,
  AiSpendAnomalyAcknowledged,
  AiInsightDigestList,
  AiInsights,
  AiSpendBreakdown,
  AiSpendForecast,
} from '@relay/contract';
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

/** The same window split by model, by step and by UTC day (REQ-418 part four). */
export async function getAiSpendBreakdown(
  client: ApiClient,
  params: URLSearchParams,
  signal: AbortSignal,
): Promise<AiSpendBreakdown> {
  const path = `/stats/ai-spend/breakdown?${params.toString()}`;
  return (await client.request<AiSpendBreakdown>(path, { signal, cookieOnly: true })).body;
}

/** This UTC month's spend and its month-end forecast (REQ-429 part two). */
export async function getAiSpendForecast(
  client: ApiClient,
  signal: AbortSignal,
): Promise<AiSpendForecast> {
  const path = '/stats/ai-spend/forecast';
  return (await client.request<AiSpendForecast>(path, { signal, cookieOnly: true })).body;
}

/** The workspace's spend anomaly flags, open ones first (REQ-598). */
export async function getSpendAnomalies(
  client: ApiClient,
  signal: AbortSignal,
): Promise<AiSpendAnomalies> {
  return (
    await client.request<AiSpendAnomalies>('/ai/spend-anomalies', { signal, cookieOnly: true })
  ).body;
}

/** Acknowledges one flag; an earlier acknowledgement comes back with `already: true`. */
export async function acknowledgeSpendAnomaly(
  client: ApiClient,
  id: string,
): Promise<AiSpendAnomalyAcknowledged> {
  const path = `/ai/spend-anomalies/${encodeURIComponent(id)}/acknowledge`;
  return (
    await client.request<AiSpendAnomalyAcknowledged>(path, { method: 'POST', cookieOnly: true })
  ).body;
}

/** Last week's AI spend insights (REQ-599). */
export async function getAiInsights(client: ApiClient, signal: AbortSignal): Promise<AiInsights> {
  return (await client.request<AiInsights>('/ai/insights', { signal, cookieOnly: true })).body;
}

/** The stored weekly digests, newest first (REQ-599 part two). */
export async function getAiInsightDigests(
  client: ApiClient,
  signal: AbortSignal,
): Promise<AiInsightDigestList> {
  const path = '/ai/insights/digests';
  return (await client.request<AiInsightDigestList>(path, { signal, cookieOnly: true })).body;
}
