import { useInfiniteQuery, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';
import type { Run, RunList, RunSummary, Stats } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { getRun, getStats, listRuns, type RunListParams } from '../api/endpoints.js';
import { COUNTS_POLL_MS, isTerminal, LIST_POLL_MS, RUN_POLL_MS } from './polling.js';
import { queryKeys } from './query-keys.js';

/** Polls and focus refetches stop once the run is terminal, or after a 4xx (REQ-036). */
function keepPolling(data: Run | undefined, error: unknown): boolean {
  // 408 and 429 are transient; any other 4xx won't change by asking again.
  const status = error instanceof ApiError ? error.status : null;
  if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false;
  }
  return data === undefined || !isTerminal(data.status);
}

export function useRun(runId: string): UseQueryResult<Run> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.run(runId),
    queryFn: ({ signal }) => getRun(client, runId, signal),
    refetchInterval: (query) =>
      keepPolling(query.state.data, query.state.error) ? RUN_POLL_MS : false,
    refetchOnWindowFocus: (query) => keepPolling(query.state.data, query.state.error),
    refetchOnReconnect: (query) => keepPolling(query.state.data, query.state.error),
  });
}

export interface RunHistory {
  first: UseQueryResult<RunList>;
  rows: RunSummary[];
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: unknown;
  loadMore: () => void;
}

interface Frozen {
  cursor: string;
  /** The first page as it stood when "Load more" was pressed. */
  rows: RunSummary[];
}

/**
 * The first page polls every 5 s; "Load more" freezes the first page's rows and cursor and
 * loads older pages from that cursor, never polled. New runs push rows off the live first
 * page, and keyset pages are strictly older than the cursor, so the frozen rows are what keeps
 * those pushed-off runs on screen (REQ-030, REQ-036). Live rows win where they overlap.
 */
export function useRunHistory(query: string | null | Omit<RunListParams, 'cursor'>): RunHistory {
  const { client } = useApi();
  // A bare workflow id is v1's list; an object adds the v2 filters (REQ-246).
  const params: Omit<RunListParams, 'cursor'> =
    typeof query === 'object' && query !== null ? query : { workflowId: query };
  const { workflowId } = params;
  const filterKey = JSON.stringify([
    params.status ?? [],
    params.trigger ?? null,
    params.createdFrom ?? null,
    params.idPrefix ?? null,
  ]);
  const first = useQuery({
    queryKey: queryKeys.runList(workflowId, filterKey),
    queryFn: ({ signal }) => listRuns(client, { ...params, cursor: null }, signal),
    refetchInterval: LIST_POLL_MS,
    refetchOnWindowFocus: true,
  });
  const [frozen, setFrozen] = useState<Frozen | null>(null);
  const older = useInfiniteQuery({
    queryKey: queryKeys.olderRuns(workflowId, frozen?.cursor ?? null, filterKey),
    queryFn: ({ pageParam, signal }) => listRuns(client, { ...params, cursor: pageParam }, signal),
    initialPageParam: frozen?.cursor ?? null,
    getNextPageParam: (last: RunList) => last.next_cursor,
    enabled: frozen !== null,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const seen = new Set<string>();
  const rows: RunSummary[] = [];
  for (const run of [
    ...(first.data?.runs ?? []),
    ...(frozen?.rows ?? []),
    ...(older.data?.pages.flatMap((p) => p.runs) ?? []),
  ]) {
    if (seen.has(run.run_id)) continue;
    seen.add(run.run_id);
    rows.push(run);
  }

  // Before the first older page arrives, or after it failed, the button stays so it can retry.
  const hasMore =
    frozen === null
      ? (first.data?.next_cursor ?? null) !== null
      : older.data === undefined || older.hasNextPage;
  return {
    first,
    rows,
    hasMore,
    loadingMore: older.isFetching,
    loadMoreError: older.error,
    loadMore: () => {
      if (older.isFetching) return;
      if (frozen === null) {
        const cursor = first.data?.next_cursor ?? null;
        if (cursor !== null && first.data) setFrozen({ cursor, rows: first.data.runs });
        return;
      }
      void (older.data === undefined ? older.refetch() : older.fetchNextPage());
    },
  };
}

/**
 * Run counts by status and trigger for runs created since `from` (REQ-226), for the runs
 * list's facets (REQ-246). Off with no window; refreshed less often than the list, since a
 * count a few seconds old misleads no one. A failure only hides the counts.
 */
export function useRunCounts(from: string | null): UseQueryResult<Stats> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.runCounts(from ?? ''),
    queryFn: ({ signal }) => getStats(client, from ?? '', signal),
    enabled: from !== null,
    refetchInterval: COUNTS_POLL_MS,
    retry: false,
  });
}
