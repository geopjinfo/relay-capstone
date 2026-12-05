import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RecoveryChild, RecoveryPreview } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { queryKeys } from './query-keys.js';

// Kept out of query-keys.ts and endpoints.ts so the first load doesn't carry recovery code: only
// the lazy Recover dialog imports this file (REQ-582).
const planKey = (runId: string) => ['runs', 'recovery-plan', runId] as const;
const path = (runId: string) => `/runs/${encodeURIComponent(runId)}/recover`;

/** The recovery plan, read only while the dialog is open. */
export function useRecoveryPlan(runId: string, open: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: planKey(runId),
    queryFn: async ({ signal }) =>
      (await client.request<RecoveryPreview>(path(runId), { signal })).body,
    enabled: open,
    subscribed: open,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** Confirms a recovery; sent once, never retried, like every mutation here. */
export function useRecover(runId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      (
        await client.request<RecoveryChild>(path(runId), {
          method: 'POST',
          body: { confirm: true },
        })
      ).body,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs() });
    },
  });
}
