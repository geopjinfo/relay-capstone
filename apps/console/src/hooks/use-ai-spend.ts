import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { AiSpend } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getAiSpend } from '../api/ai-spend.js';
import { queryKeys } from './query-keys.js';

/** One read per window: the roll-up is one snapshot, and a refetch on focus would move `to`. */
export function useAiSpend(params: URLSearchParams): UseQueryResult<AiSpend> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiSpend(params.toString()),
    queryFn: ({ signal }) => getAiSpend(client, params, signal),
    refetchOnWindowFocus: false,
  });
}
