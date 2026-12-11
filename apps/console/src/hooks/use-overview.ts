import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { ApprovalPage, RunList, Stats } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { acknowledgeRun, getStats, listApprovalPage, listRuns } from '../api/endpoints.js';
import {
  OVERVIEW_RANGES,
  overviewFrom,
  previousWindow,
  type OverviewRange,
} from '../app/overview-range.js';
import { POLLED, useLive } from '../app/live.js';
import { fromThisWorkspace } from '../app/query-client.js';
import {
  COUNTS_POLL_MS,
  focusRefetch,
  LIST_POLL_MS,
  pollInterval,
  runPollInterval,
} from './polling.js';
import { ATTENTION_RUN_STATUSES, queryKeys } from './query-keys.js';

/** Rows the workflow page's Recent runs panel shows, and so asks the api for. */
export const RECENT_RUNS_LIMIT = 6;

export interface OverviewStats {
  stats: Stats;
  /** The range that produced these stats, so placeholder data keeps its own chart frame. */
  range: OverviewRange;
  /** When the window was computed, so the chart's last column is the bucket holding it. */
  now: number;
}

/**
 * The overview's numbers (REQ-248): one `GET /stats` for the range, its window recomputed on
 * every poll so it keeps ending now. Every 30 s, like the runs list's counts; no retry, since
 * the next poll is the retry and a failed tile only says so.
 */
export function useOverviewStats(range: OverviewRange): UseQueryResult<OverviewStats> {
  const { client } = useApi();
  const cache = useQueryClient();
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.overviewStats(range),
    queryFn: async ({ signal }) => {
      const now = Date.now();
      const stats = await getStats(
        client,
        overviewFrom(range, now),
        signal,
        OVERVIEW_RANGES[range].bucket,
      );
      return { stats, range, now };
    },
    placeholderData: (previous, query) => (fromThisWorkspace(cache, query) ? previous : undefined),
    refetchInterval: (query) => pollInterval(COUNTS_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
    retry: false,
  });
}

/**
 * The window before the range's, for the tiles' change against it (D-2285). Keyed by the
 * window, so when the range's window rolls into a new bucket the baseline rolls with it
 * (`now` is the current stats' clock). A window that has passed never changes, so a read is
 * kept for ten minutes; a failed one is an error the page reads as no change, never cached as
 * an answer, and a range switch's aborted read is just dropped.
 */
export function usePreviousStats(range: OverviewRange, now: number | null): UseQueryResult<Stats> {
  const { client } = useApi();
  const window = now === null ? null : previousWindow(range, now);
  return useQuery({
    queryKey: queryKeys.overviewPrevious(range, window?.from ?? ''),
    queryFn: ({ signal }) => {
      if (window === null) throw new Error('no window yet');
      return getStats(client, window.from, signal, OVERVIEW_RANGES[range].bucket, window.to);
    },
    enabled: window !== null,
    staleTime: 600_000,
    retry: false,
  });
}

/** The newest runs, every status: the first page of `GET /runs`, polled like the runs list. */
export function useRecentRuns(): UseQueryResult<RunList> {
  const { client } = useApi();
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.overviewRuns('recent'),
    queryFn: ({ signal }) => listRuns(client, { workflowId: null, cursor: null }, signal),
    refetchInterval: (query) => runPollInterval(LIST_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
  });
}

/** A workflow's newest runs (the api lists newest first), for its page's Recent runs panel (D-2357). */
export function useWorkflowRecentRuns(workflowId: string): UseQueryResult<RunList> {
  const { client } = useApi();
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.workflowRecentRuns(workflowId),
    queryFn: ({ signal }) =>
      listRuns(client, { workflowId, cursor: null, limit: RECENT_RUNS_LIMIT }, signal),
    refetchInterval: (query) => runPollInterval(LIST_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
  });
}

/**
 * Runs that ended failed or cancelled, newest first, for the attention list. In production
 * (`acknowledged` true) that is every one nobody has acknowledged yet, whatever the range
 * (REQ-372); elsewhere it is those in the range, the window start worked out when the query runs
 * so a poll keeps it current. Undefined waits until the profile is known.
 */
export function useAttentionRuns(
  range: OverviewRange,
  acknowledged: boolean | undefined,
): UseQueryResult<RunList> {
  const { client } = useApi();
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.overviewRuns(
      acknowledged === true ? 'attention:open' : `attention:${range}`,
    ),
    queryFn: ({ signal }) =>
      listRuns(
        client,
        acknowledged === true
          ? { workflowId: null, cursor: null, status: ATTENTION_RUN_STATUSES, unacknowledged: true }
          : {
              workflowId: null,
              cursor: null,
              status: ATTENTION_RUN_STATUSES,
              createdFrom: overviewFrom(range, Date.now()),
            },
        signal,
      ),
    enabled: acknowledged !== undefined,
    refetchInterval: (query) => runPollInterval(LIST_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
  });
}

/**
 * Acknowledge one run (REQ-372). Sent once (no retry); on success the run leaves the cached
 * attention list at once, so the next poll can't flash it back, and the list is read again.
 */
export function useAcknowledgeRun() {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const key = queryKeys.overviewRuns('attention:open');
  return useMutation({
    mutationFn: (runId: string) => acknowledgeRun(client, runId),
    retry: 0,
    onSuccess: async (_answer, runId) => {
      queryClient.setQueryData<RunList>(key, (list) =>
        list === undefined ? list : { ...list, runs: list.runs.filter((r) => r.run_id !== runId) },
      );
      await queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

/** Pending approvals, oldest first: the first page of the inbox's pending tab (REQ-247). */
export function useWaitingApprovals(): UseQueryResult<ApprovalPage> {
  const { client } = useApi();
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.overviewApprovals(),
    queryFn: ({ signal }) => listApprovalPage(client, 'pending', null, signal),
    refetchInterval: (query) => pollInterval(LIST_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
  });
}
