import { useInfiniteQuery, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';
import type { Run, RunList, RunSummary } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { getRun, listRuns } from '../api/endpoints.js';
import { isTerminal, LIST_POLL_MS, RUN_POLL_MS } from './polling.js';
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
export function useRunHistory(workflowId: string | null): RunHistory {
  const { client } = useApi();
  const first = useQuery({
    queryKey: queryKeys.runList(workflowId),
    queryFn: ({ signal }) => listRuns(client, { workflowId, cursor: null }, signal),
    refetchInterval: LIST_POLL_MS,
    refetchOnWindowFocus: true,
  });
  const [frozen, setFrozen] = useState<Frozen | null>(null);
  const older = useInfiniteQuery({
    queryKey: queryKeys.olderRuns(workflowId, frozen?.cursor ?? null),
    queryFn: ({ pageParam, signal }) => listRuns(client, { workflowId, cursor: pageParam }, signal),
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
