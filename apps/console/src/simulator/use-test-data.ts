import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type {
  SampleCapture,
  SampleCaptureOpened,
  SampleSummary,
  TestCaseFile,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import {
  createSample,
  deletePin,
  getSample,
  getSampleCapture,
  openSampleCapture,
  listSamples,
  putPin,
  putTestCase,
  simulate,
  simulateLive,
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
  /** Reads again; true when that read succeeded, since a failed one keeps the last good data. */
  refresh: (signal?: AbortSignal) => Promise<boolean>;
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
    refresh: async (signal) => {
      if (signal?.aborted === true) return false;
      const cancel = (): void => {
        void queryClient.cancelQueries({ queryKey: key });
      };
      signal?.addEventListener('abort', cancel);
      try {
        await queryClient.invalidateQueries({ queryKey: key });
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
      const gone = (): boolean => signal?.aborted === true;
      return !gone() && queryClient.getQueryState(key)?.status === 'success';
    },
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
    simulateLive: (body: Parameters<typeof simulateLive>[1], signal: AbortSignal) =>
      simulateLive(client, body, signal),
    putPin: (
      workflowId: string,
      node: string,
      data: Record<string, unknown>,
      signal?: AbortSignal,
    ) => putPin(client, workflowId, node, data, signal),
    deletePin: (workflowId: string, node: string, signal?: AbortSignal) =>
      deletePin(client, workflowId, node, signal),
    getSample: (workflowId: string, id: string, signal?: AbortSignal) =>
      getSample(client, workflowId, id, signal),
    createSample: (
      workflowId: string,
      body: Parameters<typeof createSample>[2],
      signal?: AbortSignal,
    ) => createSample(client, workflowId, body, signal),
  };
}

/** How often a waiting capture session is asked about; its address lives ten minutes. */
export const CAPTURE_POLL_MS = 2_000;

/**
 * One capture session (REQ-336): `open` asks for a new address, and its status is polled every
 * two seconds while it waits. Nothing is read until a session is opened.
 */
export function useSampleCapture(
  workflowId: string,
  opened: Pick<SampleCaptureOpened, 'id'> | null,
): {
  open: (name: string) => Promise<SampleCaptureOpened>;
  status: UseQueryResult<SampleCapture>;
} {
  const { client } = useApi();
  const status = useQuery({
    queryKey: queryKeys.sampleCapture(workflowId, opened?.id ?? ''),
    enabled: opened !== null,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => getSampleCapture(client, workflowId, opened?.id ?? '', signal),
    refetchInterval: (q) =>
      q.state.data === undefined || q.state.data.status === 'waiting' ? CAPTURE_POLL_MS : false,
  });
  return { open: (name) => openSampleCapture(client, workflowId, { name }), status };
}
