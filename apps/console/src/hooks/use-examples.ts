import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { ExampleList, ExampleLoadResponse, ExampleRemoveResponse } from '@relay/contract';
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

/**
 * The load answer goes to `loaded`, never the mutation cache, and the mutation is dropped as soon
 * as it settles, so a one-time webhook secret lives only in the page's own state.
 */
export function useLoadExamples(loaded: (result: ExampleLoadResponse) => void) {
  const { client } = useApi();
  const refresh = useRefreshLists();
  return useMutation({
    gcTime: 0,
    // The summary names what loaded from the examples list, so the list refreshes first.
    mutationFn: async (): Promise<void> => {
      const result = await loadExamples(client);
      await refresh();
      loaded(result);
    },
    onError: refresh,
  });
}

export function useRemoveExamples(removed: (result: ExampleRemoveResponse) => void) {
  const { client } = useApi();
  const refresh = useRefreshLists();
  return useMutation({
    mutationFn: async (): Promise<void> => {
      removed(await removeExamples(client));
    },
    onSettled: refresh,
  });
}
