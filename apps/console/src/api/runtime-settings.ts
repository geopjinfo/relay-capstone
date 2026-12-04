// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- The settings entry point uses Zod Mini under the console CSP.
import {
  SettingsList,
  WorkspaceSetting,
  type RuntimeSettingKey,
  type SettingWrite,
} from '@relay/contract/settings';
import type { ApiClient } from './api-fetch.js';

const path = '/settings/runtime';

export async function listRuntimeSettings(client: ApiClient, signal: AbortSignal) {
  const { body } = await client.request<unknown>(path, { signal });
  return SettingsList.parse(body);
}

export async function updateRuntimeSetting(
  client: ApiClient,
  key: RuntimeSettingKey,
  write: SettingWrite,
): Promise<WorkspaceSetting> {
  const { body } = await client.request<unknown>(`${path}/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: write,
  });
  return WorkspaceSetting.parse(body);
}
