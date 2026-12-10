import type { AccountDelete } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { use } from 'react';
import { useApi } from '../api/api-context.js';
import { queryKeys } from './query-keys.js';
import { SessionsContext } from '../app/shell.js';
import { notifyRunEventSignOut } from '../api/run-events.js';
import {
  beginTotp,
  changePassword,
  confirmTotp,
  disableTotp,
  deleteAccount,
  getAccount,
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
 * TOTP set-up and turn-off (REQ-725). The secret from `begin` lives only in the mutation's
 * result, never in the query cache, so it is gone once the card resets or unmounts.
 */
export function useTotp() {
  const { client } = useApi();
  const cache = useQueryClient();
  const refresh = async (): Promise<void> => {
    await cache.invalidateQueries({ queryKey: queryKeys.account() });
  };
  const begin = useMutation({ mutationFn: (password: string) => beginTotp(client, password) });
  const confirm = useMutation({
    mutationFn: (code: string) => confirmTotp(client, code),
    onSuccess: refresh,
  });
  const disable = useMutation({
    mutationFn: (code: string) => disableTotp(client, code),
    onSuccess: refresh,
  });
  return { begin, confirm, disable };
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
