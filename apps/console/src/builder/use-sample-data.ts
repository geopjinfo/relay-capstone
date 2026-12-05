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
// A workflow can hold 50 samples and pins; a few reads at a time is plenty for a picker.
const AT_ONCE = 4;

interface Loaded {
  readonly data: SampleData;
  /** Some read failed for a reason other than a quiet "no"; what did load is still in `data`. */
  readonly partial: boolean;
}

/**
 * Example values for the data picker (REQ-319) from the samples store (REQ-334): the first
 * trigger sample and each pin of a step in `nodeIds`. Nothing is read until `enabled`, which the
 * builder sets when a picker first opens. One failed read keeps the others and sets `failed`, so
 * the picker can say some examples didn't load.
 */
export function useSampleData(
  workflowId: string,
  nodeIds: readonly string[],
  enabled: boolean,
): { data: SampleData; failed: boolean } {
  const { client } = useApi();
  const query = useQuery({
    queryKey: queryKeys.samples(workflowId),
    enabled,
    queryFn: async ({ signal }): Promise<Loaded> => {
      let list;
      try {
        list = await listSamples(client, workflowId, signal);
      } catch (e) {
        if (quiet(e)) return { data: {}, partial: false };
        throw e;
      }
      // Trigger samples come first; the first is the one a test runs with by default.
      const first = list.samples.find((s) => s.kind === 'trigger');
      const wanted = [
        ...(first === undefined ? [] : [{ id: first.id, node: null }]),
        ...list.samples.flatMap((s) =>
          s.kind === 'pin' && s.node_id !== null && nodeIds.includes(s.node_id)
            ? [{ id: s.id, node: s.node_id }]
            : [],
        ),
      ];
      let partial = false;
      const got: { node: string | null; data: unknown }[] = [];
      for (let i = 0; i < wanted.length; i += AT_ONCE) {
        const batch = wanted.slice(i, i + AT_ONCE);
        const results = await Promise.allSettled(
          batch.map((w) => getSample(client, workflowId, w.id, signal)),
        );
        results.forEach((r, j) => {
          const w = batch[j];
          if (w === undefined) return;
          if (r.status === 'fulfilled') got.push({ node: w.node, data: r.value.data });
          else if (!quiet(r.reason)) partial = true;
        });
      }
      const trigger = got.find((g) => g.node === null)?.data;
      return {
        data: {
          ...(trigger === undefined ? {} : { trigger }),
          outputs: Object.fromEntries(
            got.flatMap((g) => (g.node === null ? [] : [[g.node, g.data]])),
          ),
        },
        partial,
      };
    },
    // Samples change only when someone saves one; the builder doesn't need them live.
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  return { data: query.data?.data ?? {}, failed: query.isError || query.data?.partial === true };
}
