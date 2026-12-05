import { useInfiniteQuery } from '@tanstack/react-query';
import type { AiRequestEntry, AiRequestList } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { listAiRequests } from '../api/ai-requests.js';
import { queryKeys } from './query-keys.js';

export interface AiRequestHistory {
  isPending: boolean;
  /** The first page's failure; a failed "Load more" is `loadMoreError`. */
  error: unknown;
  isSuccess: boolean;
  requests: AiRequestEntry[];
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: unknown;
  loadMore: () => void;
}

const NO_CURSOR: string | null = null;

/**
 * The gateway's calls, newest first, a page at a time (REQ-419). Not polled and not refetched
 * on focus: each refetch reads every loaded page through the api and the gateway.
 */
export function useAiRequests(params: URLSearchParams): AiRequestHistory {
  const { client } = useApi();
  const pages = useInfiniteQuery({
    queryKey: queryKeys.aiRequests(params.toString()),
    queryFn: ({ pageParam, signal }) => listAiRequests(client, params, pageParam, signal),
    initialPageParam: NO_CURSOR,
    getNextPageParam: (last: AiRequestList) => last.next_cursor,
    refetchOnWindowFocus: false,
  });
  return {
    isPending: pages.isPending,
    error: pages.isError && !pages.isFetchNextPageError ? pages.error : null,
    isSuccess: pages.isSuccess,
    requests: pages.data?.pages.flatMap((p) => p.requests) ?? [],
    hasMore: pages.hasNextPage,
    loadingMore: pages.isFetchingNextPage,
    loadMoreError: pages.isFetchNextPageError ? pages.error : null,
    loadMore: () => {
      if (!pages.isFetchingNextPage) void pages.fetchNextPage();
    },
  };
}
