import type { AccountDelete } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { use } from 'react';
import { useApi } from '../api/api-context.js';
import { queryKeys } from './query-keys.js';
import { SessionsContext } from '../app/shell.js';
import {
  changePassword,
  deleteAccount,
  getAccount,
  renameAccount,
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
  return useMutation({
    mutationFn: (c: AccountChange) =>
      c.kind === 'rename' ? renameAccount(client, c.displayName) : changePassword(client, c.body),
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.account() });
    },
  });
}

/** Deleting ends the session, so the console goes back to sign-in. */
export function useDeleteAccount() {
  const { client } = useApi();
  const sessions = use(SessionsContext);
  return useMutation({
    mutationFn: (body: AccountDelete) => deleteAccount(client, body),
    onSuccess: () => {
      const now = sessions?.get();
      if (now?.status === 'signed_in')
        sessions?.set({ status: 'signed_out', methods: now.methods, ended: false });
    },
  });
}
