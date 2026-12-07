import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { AiSpend, AiSpendBreakdown } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getAiSpend, getAiSpendBreakdown } from '../api/ai-spend.js';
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

/** The window's splits, read once like the roll-up beside it. */
export function useAiSpendBreakdown(params: URLSearchParams): UseQueryResult<AiSpendBreakdown> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiSpend(`breakdown:${params.toString()}`),
    queryFn: ({ signal }) => getAiSpendBreakdown(client, params, signal),
    refetchOnWindowFocus: false,
  });
}
