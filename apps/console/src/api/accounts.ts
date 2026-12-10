import type {
  InvitePreview,
  PasswordResetConfirm,
  SignInOptions,
  SignupAccepted,
  SignupRequest,
} from '@relay/contract';
import { ApiError, type ApiClient } from './api-fetch.js';

/**
 * The v3 sign-up, verify, reset and invite calls (REQ-720, REQ-721, REQ-723, REQ-732). All but
 * accept run before sign-in, so they send no bearer token. Shapes from `@relay/contract` (D-2090).
 */

/** Null when the api has no v3 access routes yet (404), so the pages say sign-up isn't offered. */
export async function getSignInOptions(
  client: ApiClient,
  signal: AbortSignal,
): Promise<SignInOptions | null> {
  try {
    return (await client.request<SignInOptions>('/auth/options', { signal, cookieOnly: true }))
      .body;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function signUp(client: ApiClient, request: SignupRequest): Promise<SignupAccepted> {
  const init = { method: 'POST', body: request, cookieOnly: true } as const;
  return (await client.request<SignupAccepted>('/signup', init)).body;
}

export async function verifyEmail(client: ApiClient, token: string): Promise<void> {
  await client.request('/signup/verify', { method: 'POST', body: { token }, cookieOnly: true });
}

export async function resendVerification(client: ApiClient, email: string): Promise<void> {
  await client.request('/signup/resend', { method: 'POST', body: { email }, cookieOnly: true });
}

export async function requestPasswordReset(client: ApiClient, email: string): Promise<void> {
  await client.request('/auth/reset', { method: 'POST', body: { email }, cookieOnly: true });
}

export async function confirmPasswordReset(
  client: ApiClient,
  request: PasswordResetConfirm,
): Promise<void> {
  const init = { method: 'POST', body: request, cookieOnly: true } as const;
  await client.request('/auth/reset/confirm', init);
}

export async function getInvitePreview(
  client: ApiClient,
  token: string,
  signal: AbortSignal,
): Promise<InvitePreview> {
  const path = `/invites/${encodeURIComponent(token)}`;
  return (await client.request<InvitePreview>(path, { signal, cookieOnly: true })).body;
}

export async function acceptInvite(client: ApiClient, token: string): Promise<void> {
  await client.request(`/invites/${encodeURIComponent(token)}/accept`, { method: 'POST' });
}
