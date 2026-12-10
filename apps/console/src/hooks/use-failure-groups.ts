import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { FailureStats } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getFailureStats } from '../api/endpoints.js';
import { POLLED, useLive } from '../app/live.js';
import { COUNTS_POLL_MS, focusRefetch, pollInterval } from './polling.js';
import { queryKeys } from './query-keys.js';
import { useBootFlags } from './use-profile.js';

/** Only a production api with failure routing on serves `GET /stats/failures` (REQ-238). */
export function useFailureRoutingOn(): boolean {
  const boot = useBootFlags();
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_FAILURE_ROUTING' && value)
  );
}

/**
 * Failed runs grouped by error code from the runs list's range start (D-2275), polled like the
 * facet counts. Always a named `from`: the api's own default window is 24 hours, which an
 * all-time list would contradict.
 */
export function useFailureGroups(query: {
  from: string;
  workflowId: string | null;
}): UseQueryResult<FailureStats> {
  const { client } = useApi();
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.failureGroups(query.from, query.workflowId ?? ''),
    queryFn: ({ signal }) => getFailureStats(client, query, signal),
    refetchInterval: (q) => pollInterval(COUNTS_POLL_MS, live, q.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
    retry: false,
  });
}
