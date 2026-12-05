// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- The setup entry point uses Zod Mini under the console CSP.
import { SetupInviteReceipt, SetupResponse, type SetupWrite } from '@relay/contract/setup';
import type { InviteWrite } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { queryKeys } from './query-keys.js';

const path = '/workspace/setup';

/**
 * The first-run setup state for this user (REQ-431). A write that loses a version race rereads
 * it; finishing with a starter workflow refreshes the workflow lists and calls `finished`.
 */
export function useWorkspaceSetup(userId: string, finished: (workflowId: string) => void) {
  const { client } = useApi();
  const cache = useQueryClient();
  const setupKey = queryKeys.workspaceSetup(userId);
  const status = useQuery({
    queryKey: setupKey,
    queryFn: async ({ signal }) =>
      SetupResponse.parse((await client.request<unknown>(path, { signal, cookieOnly: true })).body),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const change = useMutation({
    mutationFn: async (body: SetupWrite) =>
      SetupResponse.parse(
        (await client.request<unknown>(path, { method: 'PUT', body, cookieOnly: true })).body,
      ),
    onMutate: () => cache.cancelQueries({ queryKey: setupKey }),
    onSuccess: (setup, { action }) => {
      cache.setQueryData(setupKey, setup);
      if (action === 'finish' && setup.progress?.workflow_id) {
        void cache.invalidateQueries({ queryKey: queryKeys.workflows() });
        void cache.invalidateQueries({ queryKey: queryKeys.workflowPages() });
        finished(setup.progress.workflow_id);
      }
    },
    onError: async (error) => {
      if (error instanceof ApiError && error.status === 409) await status.refetch();
    },
  });
  return { status, change };
}

/**
 * An invitation from the wizard. The request runs under the visit's abort signal, so a page
 * hidden mid-request never shows the token; `issued` gets the parsed receipt otherwise.
 */
export function useSetupInvite(handlers: {
  signal: () => AbortSignal | undefined;
  issued: (receipt: SetupInviteReceipt) => void;
  busy: (busy: boolean) => void;
}) {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (body: InviteWrite) => {
      const signal = handlers.signal();
      if (signal === undefined) return;
      const { body: invite } = await client.request<unknown>('/workspace/invites', {
        method: 'POST',
        body,
        cookieOnly: true,
        signal,
      });
      if (!signal.aborted) handlers.issued(SetupInviteReceipt.parse(invite));
    },
    onMutate: () => {
      handlers.busy(true);
    },
    onSettled: () => {
      handlers.busy(false);
    },
    onSuccess: () => cache.invalidateQueries({ queryKey: queryKeys.audit() }),
  });
}
