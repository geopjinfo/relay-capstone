import type {
  Account,
  AccountDelete,
  AccountExportCreated,
  AccountExports,
  TotpEnrolment,
} from '@relay/contract';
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

/** `POST /account/totp` (REQ-725): a new secret, shown once; TOTP stays off until confirmed. */
export async function beginTotp(client: ApiClient, password: string): Promise<TotpEnrolment> {
  const init = { method: 'POST', body: { password } } as const;
  return (await client.request<TotpEnrolment>('/account/totp', init)).body;
}

export async function confirmTotp(client: ApiClient, code: string): Promise<void> {
  await client.request('/account/totp/confirm', { method: 'POST', body: { code } });
}

export async function disableTotp(client: ApiClient, code: string): Promise<void> {
  await client.request('/account/totp', { method: 'DELETE', body: { code } });
}

/** `DELETE /account/identities/{provider}` (REQ-722): unlinks and ends the account's other sessions. */
export async function unlinkIdentity(client: ApiClient, provider: string): Promise<void> {
  await client.request(`/account/identities/${encodeURIComponent(provider)}`, {
    method: 'DELETE',
  });
}

/** `POST /account/export` (REQ-726): builds the file before it answers, so it can take a while. */
export async function createAccountExport(client: ApiClient): Promise<AccountExportCreated> {
  return (await client.request<AccountExportCreated>('/account/export', { method: 'POST' })).body;
}

/** `GET /account/exports`: the files still downloadable; null on an api without exports. */
export async function listAccountExports(
  client: ApiClient,
  signal: AbortSignal,
): Promise<AccountExports | null> {
  try {
    return (await client.request<AccountExports>('/account/exports', { signal })).body;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** A plain link: the browser downloads the file with the session cookie, like the audit export. */
export function accountExportHref(id: string): string {
  return `/account/exports/${encodeURIComponent(id)}`;
}
