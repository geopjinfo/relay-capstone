import type {
  EvalRun,
  EvalRunComparison,
  EvalRunDetail,
  EvalRunList,
  EvalSchedule,
  EvalSuite,
  EvalSuiteList,
  EvalSuiteSave,
} from '@relay/contract';
import { ApiError, type ApiClient } from './api-fetch.js';

// Eval suites and runs (REQ-283) are a signed-in session's only, so no bearer token is sent.
const SESSION = { cookieOnly: true } as const;

export async function listEvalSuites(
  client: ApiClient,
  signal: AbortSignal,
): Promise<EvalSuiteList> {
  return (await client.request<EvalSuiteList>('/ai/eval-suites', { ...SESSION, signal })).body;
}

/** The newest version of one suite, with its prompt, schema and cases. */
export async function getEvalSuite(
  client: ApiClient,
  name: string,
  signal: AbortSignal,
): Promise<EvalSuite> {
  const path = `/ai/eval-suites/${encodeURIComponent(name)}`;
  return (await client.request<EvalSuite>(path, { ...SESSION, signal })).body;
}

export async function listEvalRuns(
  client: ApiClient,
  suite: string,
  cursor: string | null,
  signal: AbortSignal,
): Promise<EvalRunList> {
  const query = new URLSearchParams({ suite });
  if (cursor !== null) query.set('cursor', cursor);
  const path = `/ai/eval-runs?${query.toString()}`;
  return (await client.request<EvalRunList>(path, { ...SESSION, signal })).body;
}

export async function getEvalRun(
  client: ApiClient,
  id: string,
  signal: AbortSignal,
): Promise<EvalRunDetail> {
  const path = `/ai/eval-runs/${encodeURIComponent(id)}`;
  return (await client.request<EvalRunDetail>(path, { ...SESSION, signal })).body;
}

/** Saves the suite's next version (201), or answers the newest when nothing changed (200). */
export async function saveEvalSuite(
  client: ApiClient,
  name: string,
  body: EvalSuiteSave,
): Promise<EvalSuite> {
  const path = `/ai/eval-suites/${encodeURIComponent(name)}`;
  return (await client.request<EvalSuite>(path, { ...SESSION, method: 'POST', body })).body;
}

/** Queues a run of the suite's newest version. */
export async function startEvalRun(client: ApiClient, suite: string): Promise<EvalRun> {
  const path = `/ai/eval-suites/${encodeURIComponent(suite)}/runs`;
  return (await client.request<EvalRun>(path, { ...SESSION, method: 'POST', body: {} })).body;
}

export async function cancelEvalRun(client: ApiClient, id: string): Promise<EvalRun> {
  const path = `/ai/eval-runs/${encodeURIComponent(id)}/cancel`;
  return (await client.request<EvalRun>(path, { ...SESSION, method: 'POST' })).body;
}

/** The suite's cron schedule (REQ-500), or null when it has none. */
export async function getEvalSchedule(
  client: ApiClient,
  suite: string,
  signal: AbortSignal,
): Promise<EvalSchedule | null> {
  const path = `/ai/eval-suites/${encodeURIComponent(suite)}/schedule`;
  try {
    return (await client.request<EvalSchedule>(path, { ...SESSION, signal })).body;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

/** Run `id` against the earlier run `against`, case by case (REQ-501). */
export async function compareEvalRuns(
  client: ApiClient,
  id: string,
  against: string,
  signal: AbortSignal,
): Promise<EvalRunComparison> {
  const path = `/ai/eval-runs/${encodeURIComponent(id)}/compare?${new URLSearchParams({ against }).toString()}`;
  return (await client.request<EvalRunComparison>(path, { ...SESSION, signal })).body;
}
