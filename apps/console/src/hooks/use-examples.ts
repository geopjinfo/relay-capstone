import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { ExampleList } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { listExamples, loadExamples, removeExamples } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

/** Which workflows are examples (REQ-346); read only where the api serves the route. */
export function useExamples(enabled: boolean): UseQueryResult<ExampleList> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.examples(),
    queryFn: ({ signal }) => listExamples(client, signal),
    enabled,
    retry: false,
  });
}

/** Both change the workflow list, so each refreshes every list and the tags. */
function useRefreshLists() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.workflows() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.workflowPages() }),
    ]);
}

export function useLoadExamples() {
  const { client } = useApi();
  const refresh = useRefreshLists();
  return useMutation({ mutationFn: () => loadExamples(client), onSettled: refresh });
}

export function useRemoveExamples() {
  const { client } = useApi();
  const refresh = useRefreshLists();
  return useMutation({ mutationFn: () => removeExamples(client), onSettled: refresh });
}
