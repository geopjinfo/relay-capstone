import type { PasswordResetConfirm, SignupRequest } from '@relay/contract';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import {
  acceptInvite,
  confirmPasswordReset,
  getInvitePreview,
  getSignInOptions,
  requestPasswordReset,
  resendVerification,
  signUp,
  verifyEmail,
} from '../api/accounts.js';
import { useApi } from '../api/api-context.js';

/** What sign-up offers on this install; null when the api has no v3 access routes. */
export function useSignInOptions() {
  const { client } = useApi();
  return useQuery({
    queryKey: ['auth-options'],
    queryFn: ({ signal }) => getSignInOptions(client, signal),
    retry: false,
  });
}

export function useInvitePreview(token: string) {
  const { client } = useApi();
  return useQuery({
    queryKey: ['invite-preview', token],
    queryFn: ({ signal }) => getInvitePreview(client, token, signal),
    retry: false,
  });
}

/**
 * The one-shot calls of the signed-out pages. They are plain promises, not mutations, since
 * each page keeps its own busy and failure state and nothing in the cache changes.
 */
export function useAccessActions() {
  const { client } = useApi();
  return useMemo(
    () => ({
      signUp: (request: SignupRequest) => signUp(client, request),
      verifyEmail: (token: string) => verifyEmail(client, token),
      resendVerification: (email: string) => resendVerification(client, email),
      requestPasswordReset: (email: string) => requestPasswordReset(client, email),
      confirmPasswordReset: (request: PasswordResetConfirm) =>
        confirmPasswordReset(client, request),
      acceptInvite: (token: string) => acceptInvite(client, token),
    }),
    [client],
  );
}
