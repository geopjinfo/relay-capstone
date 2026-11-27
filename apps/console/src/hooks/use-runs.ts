import { useInfiniteQuery, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';
import type { Run, RunList, RunSummary } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getRun, listRuns } from '../api/endpoints.js';
import { isTerminal, LIST_POLL_MS, RUN_POLL_MS } from './polling.js';
import { queryKeys } from './query-keys.js';

export function useRun(runId: string): UseQueryResult<Run> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.run(runId),
    queryFn: ({ signal }) => getRun(client, runId, signal),
    // No further polls once the run can't change again (REQ-036).
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status !== undefined && isTerminal(status) ? false : RUN_POLL_MS;
    },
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

/**
 * The first page polls every 5 s; older pages load on demand from the cursor the first page had
 * when "Load more" was first pressed and are never polled. Keyset cursors are stable under
 * inserts, so rows only need de-duplicating where the two overlap (REQ-030, REQ-036).
 */
export function useRunHistory(workflowId: string | null): RunHistory {
  const { client } = useApi();
  const first = useQuery({
    queryKey: queryKeys.runList(workflowId),
    queryFn: ({ signal }) => listRuns(client, { workflowId, cursor: null }, signal),
    refetchInterval: LIST_POLL_MS,
    refetchOnWindowFocus: true,
  });
  const [from, setFrom] = useState<string | null>(null);
  const older = useInfiniteQuery({
    queryKey: queryKeys.olderRuns(workflowId, from),
    queryFn: ({ pageParam, signal }) => listRuns(client, { workflowId, cursor: pageParam }, signal),
    initialPageParam: from,
    getNextPageParam: (last: RunList) => last.next_cursor,
    enabled: from !== null,
    refetchOnWindowFocus: false,
  });

  const seen = new Set<string>();
  const rows: RunSummary[] = [];
  for (const run of [
    ...(first.data?.runs ?? []),
    ...(older.data?.pages.flatMap((p) => p.runs) ?? []),
  ]) {
    if (seen.has(run.run_id)) continue;
    seen.add(run.run_id);
    rows.push(run);
  }

  const hasMore = from === null ? (first.data?.next_cursor ?? null) !== null : older.hasNextPage;
  return {
    first,
    rows,
    hasMore,
    loadingMore: older.isFetching,
    loadMoreError: older.error,
    loadMore: () => {
      if (from === null) {
        const cursor = first.data?.next_cursor ?? null;
        if (cursor !== null) setFrom(cursor);
        return;
      }
      if (!older.isFetching) void older.fetchNextPage();
    },
  };
}
