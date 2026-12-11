import type { AccountDelete } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { use, useCallback } from 'react';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { queryKeys } from './query-keys.js';
import { SessionsContext } from '../app/shell.js';
import { notifyRunEventSignOut } from '../api/run-events.js';
import {
  beginTotp,
  changePassword,
  confirmTotp,
  disableTotp,
  deleteAccount,
  accountExportHref,
  createAccountExport,
  getAccount,
  listAccountExports,
  renameAccount,
  unlinkIdentity,
  type PasswordChangeBody,
} from '../api/account-settings.js';

export function useAccount() {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.account(),
    queryFn: ({ signal }) => getAccount(client, signal),
    retry: false,
  });
}

export type AccountChange =
  { kind: 'rename'; displayName: string } | { kind: 'password'; body: PasswordChangeBody };

export function useAccountChange() {
  const { client } = useApi();
  const cache = useQueryClient();
  const sessions = use(SessionsContext);
  return useMutation({
    mutationFn: (c: AccountChange) =>
      c.kind === 'rename' ? renameAccount(client, c.displayName) : changePassword(client, c.body),
    onSuccess: (_answer, c) => {
      // The user menu reads the name from the session, which isn't read again until sign-in.
      const now = sessions?.get();
      if (c.kind !== 'rename' || now?.status !== 'signed_in') return;
      const user = { ...now.session.user, display_name: c.displayName };
      sessions?.set({ ...now, session: { ...now.session, user } });
    },
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.account() });
    },
  });
}

/**
 * Deleting ends the session, so the console goes back to sign-in the way sign-out does: polls
 * stop first, and the session's other tabs are told to leave too.
 */
export function useDeleteAccount() {
  const { client } = useApi();
  const cache = useQueryClient();
  const sessions = use(SessionsContext);
  return useMutation({
    mutationFn: (body: AccountDelete) => deleteAccount(client, body),
    onError: async (error) => {
      // The account's owned orgs changed since it was read; re-read so the card lists them.
      if (error instanceof ApiError && error.code === 'sole_org_owner') {
        await cache.invalidateQueries({ queryKey: queryKeys.account() });
      }
    },
    onSuccess: async () => {
      const now = sessions?.get();
      if (now?.status !== 'signed_in') return;
      await cache.cancelQueries();
      sessions?.set({ status: 'signed_out', methods: now.methods, ended: false });
      notifyRunEventSignOut(now.runEventSession);
    },
  });
}

/**
 * TOTP set-up and turn-off (REQ-725). `begin` is a plain call, not a mutation, so the new secret
 * and the password never sit in the mutation cache: the secret lives only in the set-up form's
 * state and is gone once it resets or unmounts. The code mutations keep nothing after they
 * settle either.
 */
export function useTotp() {
  const { client } = useApi();
  const cache = useQueryClient();
  const refresh = async (): Promise<void> => {
    await cache.invalidateQueries({ queryKey: queryKeys.account() });
  };
  const begin = useCallback((password: string) => beginTotp(client, password), [client]);
  const confirm = useMutation({
    mutationFn: (code: string) => confirmTotp(client, code),
    onSuccess: refresh,
    gcTime: 0,
  });
  const disable = useMutation({
    mutationFn: (code: string) => disableTotp(client, code),
    onSuccess: refresh,
    gcTime: 0,
  });
  return { begin, confirm, disable, refresh };
}

/** Unlinking a provider (REQ-722); the account is re-read so the card shows what is left. */
export function useUnlinkIdentity() {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (provider: string) => unlinkIdentity(client, provider),
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.account() });
    },
  });
}

export { accountExportHref };

/** The person's data exports (REQ-726 part three), newest first. */
export function useAccountExports(enabled: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.accountExports(),
    queryFn: ({ signal }) => listAccountExports(client, signal),
    enabled,
    retry: false,
    // Private file ids and sizes: gone from the cache once the card unmounts.
    gcTime: 0,
  });
}

export function useCreateAccountExport() {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: () => createAccountExport(client),
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.accountExports() });
    },
  });
}
