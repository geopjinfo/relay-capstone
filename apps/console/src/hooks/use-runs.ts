import { useInfiniteQuery, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';
import type {
  Run,
  RunList,
  RunSummary,
  RunVersion,
  Stats,
  Step,
  StepRetries,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import {
  getRun,
  getRunVersion,
  getStats,
  getStepRetries,
  listRuns,
  type RunListParams,
} from '../api/endpoints.js';
import { POLLED, useLive } from '../app/live.js';
import {
  COUNTS_POLL_MS,
  focusRefetch,
  isTerminal,
  LIST_POLL_MS,
  pollInterval,
  RUN_POLL_MS,
  runPollInterval,
} from './polling.js';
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

function allFinished(list: RunList | undefined): boolean {
  return list !== undefined && list.runs.length > 0 && list.runs.every((r) => isTerminal(r.status));
}

export function useRun(runId: string): UseQueryResult<Run> {
  const { client } = useApi();
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.run(runId),
    queryFn: ({ signal }) => getRun(client, runId, signal),
    refetchInterval: (query) =>
      keepPolling(query.state.data, query.state.error)
        ? runPollInterval(RUN_POLL_MS, live, query.state)
        : false,
    refetchOnWindowFocus: (query) =>
      focusRefetch(live) && keepPolling(query.state.data, query.state.error),
    refetchOnReconnect: (query) =>
      focusRefetch(live) && keepPolling(query.state.data, query.state.error),
    meta: POLLED,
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
export function useRunHistory(
  query: string | null | Omit<RunListParams, 'cursor'>,
  /** False holds the first page, such as until the profile says which filters apply. */
  enabled = true,
): RunHistory {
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
    params.retrying ?? false,
    params.minDurationMs ?? null,
  ]);
  const live = useLive();
  const first = useQuery({
    queryKey: queryKeys.runList(workflowId, params),
    queryFn: ({ signal }) => listRuns(client, { ...params, cursor: null }, signal),
    enabled,
    // A page of finished runs only changes when a new run arrives, so it polls slower.
    refetchInterval: (query) =>
      runPollInterval(LIST_POLL_MS, live, query.state, () => allFinished(query.state.data)),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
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
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.runCounts(from ?? ''),
    queryFn: ({ signal }) => getStats(client, from ?? '', signal),
    enabled: from !== null,
    refetchInterval: (query) => pollInterval(COUNTS_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
    retry: false,
  });
}

/** The version a run executes and the one serving now (REQ-374); read once per run page. */
export function useRunVersion(runId: string): UseQueryResult<RunVersion> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.runVersion(runId),
    queryFn: ({ signal }) => getRunVersion(client, runId, signal),
    staleTime: Infinity,
    retry: false,
  });
}

/** A step's retries explained (REQ-386); the production api serves the route. */
export function useStepRetries(
  runId: string,
  step: Pick<Step, 'step_seq' | 'attempt' | 'status'>,
): UseQueryResult<StepRetries> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.stepRetries(runId, step.step_seq, step.attempt, step.status),
    queryFn: ({ signal }) => getStepRetries(client, runId, step.step_seq, signal),
    staleTime: Infinity,
    retry: false,
  });
}
