import type { Organization } from '@relay/contract';
import {
  WorkspaceSetting,
  type RuntimeSettingKey,
  type SettingWrite,
} from '@relay/contract/settings';
import type { ApiClient } from './api-fetch.js';

export async function getOrganization(
  client: ApiClient,
  signal: AbortSignal,
): Promise<Organization> {
  return (await client.request<Organization>('/organization', { signal })).body;
}

export async function renameOrganization(client: ApiClient, name: string): Promise<Organization> {
  return (await client.request<Organization>('/organization', { method: 'PATCH', body: { name } }))
    .body;
}

/** The value every workspace inherits (REQ-430); the api checks the caller is an org admin. */
export async function putOrgSetting(
  client: ApiClient,
  key: RuntimeSettingKey,
  write: SettingWrite,
): Promise<WorkspaceSetting> {
  const { body } = await client.request<unknown>(`/settings/org/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: write,
  });
  return WorkspaceSetting.parse(body);
}
