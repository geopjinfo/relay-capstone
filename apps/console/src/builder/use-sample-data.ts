import { useQuery } from '@tanstack/react-query';
import { ApiError } from '../api/api-fetch.js';
import { useApi } from '../api/api-context.js';
import { getSample, listSamples } from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';
import type { SampleData } from './data-sources.js';

// The graded profile has no samples routes (404), and a member without `runs:read` can list
// samples but not read their data (403): both just mean the picker shows no example values.
const quiet = (e: unknown): boolean =>
  e instanceof ApiError && (e.status === 404 || e.status === 403);

/**
 * Example values for the data picker (REQ-319) from the samples store (REQ-334): the first
 * trigger sample and each step's pin. `failed` is set when the store answered with anything but
 * a quiet "no", so the picker can say the examples didn't load.
 */
export function useSampleData(workflowId: string): { data: SampleData; failed: boolean } {
  const { client } = useApi();
  const query = useQuery({
    queryKey: queryKeys.samples(workflowId),
    queryFn: async ({ signal }): Promise<SampleData> => {
      let list;
      try {
        list = await listSamples(client, workflowId, signal);
      } catch (e) {
        if (quiet(e)) return {};
        throw e;
      }
      // Trigger samples come first; the first is the one a test runs with by default.
      const first = list.samples.find((s) => s.kind === 'trigger');
      const pins = list.samples.filter((s) => s.kind === 'pin' && s.node_id !== null);
      const read = async (id: string): Promise<unknown> => {
        try {
          return (await getSample(client, workflowId, id, signal)).data;
        } catch (e) {
          if (quiet(e)) return undefined;
          throw e;
        }
      };
      const [trigger, ...outputs] = await Promise.all([
        first === undefined ? undefined : read(first.id),
        ...pins.map((p) => read(p.id)),
      ]);
      return {
        ...(trigger === undefined ? {} : { trigger }),
        outputs: Object.fromEntries(
          pins.flatMap((p, i) =>
            p.node_id === null || outputs[i] === undefined ? [] : [[p.node_id, outputs[i]]],
          ),
        ),
      };
    },
    // Samples change only when someone saves one; the builder doesn't need them live.
    staleTime: 60_000,
    retry: false,
  });
  return { data: query.data ?? {}, failed: query.isError };
}
