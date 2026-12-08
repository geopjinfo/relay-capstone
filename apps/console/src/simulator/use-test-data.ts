import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { SampleSummary, TestCaseFile } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import {
  createSample,
  deletePin,
  getSample,
  listSamples,
  putPin,
  putTestCase,
  simulate,
} from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';

export interface StoredTestData {
  /** Named trigger bodies, without data until one is picked. */
  readonly triggers: readonly SampleSummary[];
  /** Pinned outputs by step id. */
  readonly pins: Readonly<Record<string, Record<string, unknown>>>;
}

/**
 * The workflow's saved samples and pins (REQ-334). Only the production profile has the routes,
 * so `workflowId` is null elsewhere and nothing is asked. A pin's data needs its own read, and a
 * workflow holds at most 50, so they're read together.
 */
export function useStoredTestData(workflowId: string | null): {
  query: UseQueryResult<StoredTestData>;
  refresh: () => Promise<void>;
} {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const key = queryKeys.testData(workflowId ?? '');
  const query = useQuery({
    queryKey: key,
    enabled: workflowId !== null,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }): Promise<StoredTestData> => {
      const id = workflowId ?? '';
      const { samples } = await listSamples(client, id, signal);
      const pinned = await Promise.all(
        samples
          .filter((s) => s.kind === 'pin' && s.node_id !== null)
          .map(async (s): Promise<[string, Record<string, unknown>]> => [
            s.node_id ?? '',
            (await getSample(client, id, s.id, signal)).data,
          ]),
      );
      return {
        triggers: samples.filter((s) => s.kind === 'trigger'),
        pins: Object.fromEntries(pinned),
      };
    },
  });
  return {
    query,
    refresh: () => queryClient.invalidateQueries({ queryKey: key }),
  };
}

/** The Test panel's calls, bound to the session's client: run a simulation, and save samples and pins. */
export function useTestCalls() {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return {
    /** Creates a test case only, never replacing one of that name (REQ-337). */
    createTestCase: async (workflowId: string, name: string, file: TestCaseFile) => {
      await putTestCase(client, workflowId, name, { case: file, revision: 0 });
      await queryClient.invalidateQueries({ queryKey: queryKeys.testCases(workflowId) });
    },
    simulate: (body: Parameters<typeof simulate>[1], signal: AbortSignal) =>
      simulate(client, body, signal),
    putPin: (workflowId: string, node: string, data: Record<string, unknown>) =>
      putPin(client, workflowId, node, data),
    deletePin: (workflowId: string, node: string) => deletePin(client, workflowId, node),
    getSample: (workflowId: string, id: string) => getSample(client, workflowId, id),
    createSample: (workflowId: string, body: Parameters<typeof createSample>[2]) =>
      createSample(client, workflowId, body),
  };
}
