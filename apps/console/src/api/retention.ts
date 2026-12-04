// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- This Zod Mini entry point validates retention data under the console CSP.
import {
  EraseRunResponse,
  RetentionSettings,
  SubjectErasureRequest,
  SubjectErasureResponse,
} from '@relay/contract/retention';
import type { ApiClient } from './api-fetch.js';

export { RetentionSettings, SubjectErasureRequest };

const SETTINGS_PATH = '/settings/retention';

export async function getRetention(
  client: ApiClient,
  signal: AbortSignal,
): Promise<RetentionSettings> {
  const { body } = await client.request<unknown>(SETTINGS_PATH, { signal });
  return RetentionSettings.parse(body);
}

export async function putRetention(
  client: ApiClient,
  setting: RetentionSettings,
): Promise<RetentionSettings> {
  const { body } = await client.request<unknown>(SETTINGS_PATH, { method: 'PUT', body: setting });
  return RetentionSettings.parse(body);
}

export async function eraseRun(client: ApiClient, runId: string): Promise<EraseRunResponse> {
  const { body } = await client.request<unknown>(`/runs/${encodeURIComponent(runId)}/erase`, {
    method: 'POST',
    body: { confirm: true },
  });
  return EraseRunResponse.parse(body);
}

export async function eraseSubject(
  client: ApiClient,
  request: SubjectErasureRequest,
): Promise<SubjectErasureResponse> {
  const { body } = await client.request<unknown>('/data/erasure', {
    method: 'POST',
    body: request,
  });
  return SubjectErasureResponse.parse(body);
}
