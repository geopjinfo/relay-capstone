import type { Account, AccountDelete } from '@relay/contract';
import { ApiError, type ApiClient } from './api-fetch.js';

// Type-only: the console bundles no contract Zod (D-2090), so the shapes are restated here.
export interface PasswordChangeBody {
  current_password?: string;
  new_password: string;
}

/** `GET /account` (REQ-726); null when the api has no accounts yet (before v3). */
export async function getAccount(client: ApiClient, signal: AbortSignal): Promise<Account | null> {
  try {
    return (await client.request<Account>('/account', { signal })).body;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function renameAccount(client: ApiClient, displayName: string): Promise<void> {
  await client.request('/account', { method: 'PATCH', body: { display_name: displayName } });
}

export async function changePassword(client: ApiClient, body: PasswordChangeBody): Promise<void> {
  await client.request('/account/password', { method: 'POST', body });
}

export async function deleteAccount(client: ApiClient, body: AccountDelete): Promise<void> {
  await client.request('/account', { method: 'DELETE', body });
}
