import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { SampleSummary } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import { useApi } from '../api/api-context.js';
import { getSampleDataText, listSamples } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';
import { useProfile } from './use-profile.js';

const quiet = (e: unknown): boolean =>
  e instanceof ApiError && (e.status === 404 || e.status === 403);

/**
 * A workflow's saved trigger samples (REQ-334) for Run now's "Start from" choice (D-2168),
 * listed only once the dialog opens. Only the production profile has the routes, so elsewhere
 * nothing is asked; a 404 or 403 just means there is nothing to offer. A sample's data is read
 * with a plain call and never cached, since samples copy real inputs.
 */
export function useRunNowSamples(
  workflowId: string,
  open: boolean,
): {
  list: UseQueryResult<readonly SampleSummary[]>;
  /** The list, from the cache when it's there; empty outside production. */
  fetchList: () => Promise<readonly SampleSummary[]>;
  readData: (sampleId: string) => Promise<{ text: string | null; data: Record<string, unknown> }>;
} {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const production = useProfile() === 'production';
  const options = {
    queryKey: queryKeys.runNowSamples(workflowId),
    retry: false,
    staleTime: 60_000,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<readonly SampleSummary[]> => {
      try {
        const { samples } = await listSamples(client, workflowId, signal);
        return samples.filter((s) => s.kind === 'trigger');
      } catch (e) {
        if (quiet(e)) return [];
        throw e;
      }
    },
  } as const;
  const list = useQuery({ ...options, enabled: open && production, refetchOnWindowFocus: false });
  return {
    list,
    fetchList: async () => (production ? queryClient.query(options) : []),
    readData: (sampleId) => getSampleDataText(client, workflowId, sampleId),
  };
}
