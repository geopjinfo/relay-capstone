import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { ApprovalPage, RunList, Stats } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getStats, listApprovalPage, listRuns } from '../api/endpoints.js';
import { OVERVIEW_RANGES, overviewFrom, type OverviewRange } from '../app/overview-range.js';
import { POLLED, useLive } from '../app/live.js';
import {
  COUNTS_POLL_MS,
  focusRefetch,
  LIST_POLL_MS,
  pollInterval,
  runPollInterval,
} from './polling.js';
import { ATTENTION_RUN_STATUSES, queryKeys } from './query-keys.js';

export interface OverviewStats {
  stats: Stats;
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
      return { stats, now };
    },
    refetchInterval: (query) => pollInterval(COUNTS_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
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

/**
 * Runs in the range that ended failed or cancelled, newest first, for the attention list. The
 * window start is worked out when the query runs, so a poll keeps it current.
 */
export function useAttentionRuns(range: OverviewRange): UseQueryResult<RunList> {
  const { client } = useApi();
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.overviewRuns(`attention:${range}`),
    queryFn: ({ signal }) =>
      listRuns(
        client,
        {
          workflowId: null,
          cursor: null,
          status: ATTENTION_RUN_STATUSES,
          createdFrom: overviewFrom(range, Date.now()),
        },
        signal,
      ),
    refetchInterval: (query) => runPollInterval(LIST_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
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
