import { SettingHistory, WorkspaceSettingsList } from '@relay/contract/settings-history';

import type { SettingRollback, SettingsRollback } from '@relay/contract/settings-rollback';
import { WorkspaceSetting, type RuntimeSettingKey } from '@relay/contract/settings';
import type { ApiClient } from './api-fetch.js';

const path = (key: RuntimeSettingKey) => `/settings/runtime/${encodeURIComponent(key)}`;

export async function getSettingHistory(
  client: ApiClient,
  key: RuntimeSettingKey,
  signal: AbortSignal,
): Promise<SettingHistory> {
  const { body } = await client.request<unknown>(`${path(key)}/history`, { signal });
  return SettingHistory.parse(body);
}

export async function rollbackSetting(
  client: ApiClient,
  key: RuntimeSettingKey,
  rollback: SettingRollback,
): Promise<WorkspaceSetting> {
  const { body } = await client.request<unknown>(`${path(key)}/rollback`, {
    method: 'POST',
    body: rollback,
  });
  return WorkspaceSetting.parse(body);
}

export async function rollbackAllSettings(
  client: ApiClient,
  rollback: SettingsRollback,
): Promise<WorkspaceSettingsList> {
  const { body } = await client.request<unknown>('/settings/runtime/rollback', {
    method: 'POST',
    body: rollback,
  });
  return WorkspaceSettingsList.parse(body);
}
