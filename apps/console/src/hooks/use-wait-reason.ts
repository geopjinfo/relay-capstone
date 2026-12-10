import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { RunWaitReason } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { fromThisWorkspace } from '../app/query-client.js';
import { getRunWaitReason } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

/**
 * Why a queued run waits (REQ-382), read again with each poll of the run (`polledAt`), so the
 * chip comes and goes as the key's other runs finish. A failed read shows nothing.
 */
export function useWaitReason(
  runId: string,
  polledAt: number,
  enabled: boolean,
): UseQueryResult<RunWaitReason> {
  const { client } = useApi();
  const cache = useQueryClient();
  return useQuery({
    queryKey: queryKeys.runWaitReason(runId, polledAt),
    queryFn: ({ signal }) => getRunWaitReason(client, runId, signal),
    enabled,
    retry: false,
    // One entry per poll; old polls are never read again.
    gcTime: 30_000,
    refetchOnWindowFocus: false,
    placeholderData: (previous, query) => (fromThisWorkspace(cache, query) ? previous : undefined),
  });
}
