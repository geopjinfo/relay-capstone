import { useQuery } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { listPublishedTriggers } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

/** Published workflows with their triggers, shared by the schedules and inbound webhooks pages. */
export function usePublishedTriggers() {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.publishedTriggers(),
    queryFn: ({ signal }) => listPublishedTriggers(client, signal),
  });
}
