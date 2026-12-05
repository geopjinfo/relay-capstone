import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ApiError } from '../api/api-fetch.js';
import { useApi } from '../api/api-context.js';
import { getSample } from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';
import { useProfile } from '../hooks/use-profile.js';
import { useStoredTestData } from '../simulator/use-test-data.js';
import type { SampleData } from './data-sources.js';

// A member without `runs:read` can list samples but not read their data (403): that just means
// the picker shows no example values.
const quiet = (e: unknown): boolean =>
  e instanceof ApiError && (e.status === 404 || e.status === 403);

/**
 * Example values for the data picker (REQ-319) from the samples store (REQ-334). Pins come from
 * the Test panel's read of the store, the same query, so the builder asks once. The first trigger
 * sample's data is read only once `enabled`, which the builder sets when a picker first opens.
 * `failed` is set when the store answered with anything but a quiet "no".
 */
export function useSampleData(
  workflowId: string,
  nodeIds: readonly string[],
  enabled: boolean,
): { data: SampleData; failed: boolean } {
  const { client } = useApi();
  // Only production has the samples routes, as in the Test panel.
  const storeId = useProfile() === 'production' ? workflowId : null;
  const stored = useStoredTestData(storeId);
  // Trigger samples come first; the first is the one a test runs with by default.
  const first = stored.query.data?.triggers[0]?.id;
  const trigger = useQuery({
    queryKey: [...queryKeys.pickerSamples(workflowId), first ?? ''],
    enabled: enabled && storeId !== null && first !== undefined,
    queryFn: async ({ signal }): Promise<unknown> => {
      try {
        return (await getSample(client, workflowId, first ?? '', signal)).data;
      } catch (e) {
        if (quiet(e)) return null;
        throw e;
      }
    },
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const pins = stored.query.data?.pins;
  const body: unknown = trigger.data;
  // Stable while nothing changes, so the picker's sources aren't rebuilt on every render.
  const steps = nodeIds.join('\u0000');
  const data = useMemo((): SampleData => {
    const kept = new Set(steps.split('\u0000'));
    const outputs = Object.fromEntries(Object.entries(pins ?? {}).filter(([id]) => kept.has(id)));
    return { ...(body === undefined || body === null ? {} : { trigger: body }), outputs };
  }, [pins, body, steps]);
  return {
    data,
    failed:
      (stored.query.isError && !quiet(stored.query.error)) ||
      (trigger.isError && !quiet(trigger.error)),
  };
}
