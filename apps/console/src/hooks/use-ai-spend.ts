import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import type {
  AiSpend,
  AiSpendAnomalies,
  AiSpendAnomalyAcknowledged,
  AiInsightDigestList,
  AiInsights,
  AiSpendBreakdown,
  AiSpendForecast,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import {
  acknowledgeSpendAnomaly,
  getAiSpend,
  getAiSpendBreakdown,
  getAiSpendForecast,
  getSpendAnomalies,
  getAiInsightDigests,
  getAiInsights,
} from '../api/ai-spend.js';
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

const anomaliesKey = queryKeys.aiSpend('anomalies');

/**
 * The spend flags, shared by the usage page and the overview. The sweep judges a day once, so a
 * minute-old list is fresh enough and moving between the two pages reads it once (REQ-598).
 */
export function useSpendAnomalies(enabled = true): UseQueryResult<AiSpendAnomalies> {
  const { client } = useApi();
  return useQuery({
    queryKey: anomaliesKey,
    enabled,
    queryFn: ({ signal }) => getSpendAnomalies(client, signal),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}

/** Last week's insights: fixed until the week turns, so a minute-old answer is fresh enough. */
export function useAiInsights(): UseQueryResult<AiInsights> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiSpend('insights'),
    queryFn: ({ signal }) => getAiInsights(client, signal),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}

/** A flag the api no longer has; `refreshed` says whether the list was read again since. */
export class SpendAnomalyGone extends Error {
  constructor(
    readonly refreshed: boolean,
    options?: ErrorOptions,
  ) {
    super('spend anomaly not found', options);
    this.name = 'SpendAnomalyGone';
  }
}

/** Acknowledges one flag and puts the answer in the shared list; a 404 reads the list again. */
export function useAcknowledgeSpendAnomaly(): UseMutationResult<
  AiSpendAnomalyAcknowledged,
  Error,
  string
> {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      try {
        return await acknowledgeSpendAnomaly(client, id);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        // Read the list again now, page or no page, and say it is fresh only if this read answered:
        // an invalidate skips a list no page is reading and leaves its old status behind.
        const refreshed = await queryClient
          .query({
            queryKey: anomaliesKey,
            queryFn: ({ signal }) => getSpendAnomalies(client, signal),
            staleTime: 0,
          })
          .then(
            () => true,
            () => false,
          );
        throw new SpendAnomalyGone(refreshed, { cause: error });
      }
    },
    onSuccess: ({ anomaly }) => {
      queryClient.setQueryData<AiSpendAnomalies>(anomaliesKey, (old) =>
        old === undefined
          ? old
          : { anomalies: old.anomalies.map((a) => (a.id === anomaly.id ? anomaly : a)) },
      );
    },
    onError: (error) => {
      if (!(error instanceof SpendAnomalyGone)) {
        void queryClient.invalidateQueries({ queryKey: anomaliesKey });
      }
    },
  });
}

/** The stored weekly digests: a new one appears at most once a week. */
export function useAiInsightDigests(): UseQueryResult<AiInsightDigestList> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiSpend('insight-digests'),
    queryFn: ({ signal }) => getAiInsightDigests(client, signal),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}
