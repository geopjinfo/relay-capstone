import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { AiSpend, AiSpendBreakdown, AiSpendForecast } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getAiSpend, getAiSpendBreakdown, getAiSpendForecast } from '../api/ai-spend.js';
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

/**
 * The month's forecast, shared by the usage page and the overview. It moves only as calls are
 * booked, so a minute-old answer is fresh enough and switching pages doesn't read it again.
 */
export function useAiSpendForecast(): UseQueryResult<AiSpendForecast> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiSpend('forecast'),
    queryFn: ({ signal }) => getAiSpendForecast(client, signal),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}
