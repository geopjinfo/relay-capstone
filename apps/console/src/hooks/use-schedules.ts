import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { changeSchedule, getSchedule, listPublishedTriggers } from '../api/endpoints.js';
import { POLLED, useLive } from '../app/live.js';
import { focusRefetch, LIST_POLL_MS, pollInterval } from './polling.js';
import { queryKeys } from './query-keys.js';

export type ScheduleAction = 'pause' | 'resume';

/** Published workflows with their triggers, for the schedules and inbound webhooks pages. */
export function usePublishedTriggers() {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.publishedTriggers(),
    queryFn: ({ signal }) => listPublishedTriggers(client, signal),
  });
}

/**
 * One workflow's schedule (REQ-233). `change` resolves false when `verifyWriteAccess` refuses,
 * and `undo` makes the opposite call for the toast, which rereads `refresh` itself.
 */
export function useSchedule(id: string, verifyWriteAccess: () => Promise<boolean>) {
  const { client } = useApi();
  const cache = useQueryClient();
  const live = useLive();
  const queryKey = queryKeys.schedule(id);
  const schedule = useQuery({
    queryKey,
    queryFn: ({ signal }) => getSchedule(client, id, signal),
    // The scheduler advances fire times even when this page makes no changes.
    refetchInterval: (query) => pollInterval(LIST_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
  });
  const change = useMutation({
    mutationFn: async (action: ScheduleAction) => {
      if (!(await verifyWriteAccess())) return false;
      await changeSchedule(client, id, action);
      return true;
    },
    onSuccess: async (changed) => {
      if (!changed) return;
      // A late response must not recreate the schedule entry after sign-out clears the cache.
      await Promise.all([
        cache.invalidateQueries({ queryKey }),
        cache.invalidateQueries({ queryKey: queryKeys.audit() }),
      ]);
    },
  });
  const undo = async (action: ScheduleAction): Promise<void> => {
    await changeSchedule(client, id, action);
  };
  return { schedule, change, undo, refresh: [queryKey, queryKeys.audit()] };
}
