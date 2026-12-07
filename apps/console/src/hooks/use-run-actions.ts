import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import type { RerunRequest, RerunResponse, TriggerResponse } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getRerunPreview, rerunRun, triggerWorkflow } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

export interface TriggerVariables {
  input: Record<string, unknown>;
  idempotencyKey: string;
}

/**
 * Either action adds a run, so the run lists and the 24-hour numbers read again. Not awaited:
 * the new run is announced at once, not after every list on the page has refetched.
 */
function refreshRuns(queryClient: ReturnType<typeof useQueryClient>): void {
  void Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.runs() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.allWorkflowStats() }),
  ]);
}

/** Run now (REQ-251): sent once, never retried, like every mutation here. */
export function useTriggerRun(
  workflowId: string,
): UseMutationResult<TriggerResponse, unknown, TriggerVariables> {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (v: TriggerVariables) =>
      triggerWorkflow(client, workflowId, v.input, v.idempotencyKey),
    onSuccess: () => {
      refreshRuns(queryClient);
    },
  });
}

/** Re-run a finished run as a new one (REQ-230, REQ-251). */
export function useRerun(
  runId: string,
): UseMutationResult<RerunResponse, unknown, Omit<RerunRequest, 'confirm'>> {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: Omit<RerunRequest, 'confirm'>) => rerunRun(client, runId, request),
    onSuccess: () => {
      refreshRuns(queryClient);
    },
  });
}

/** What a rerun would send, read only while its dialog is open (REQ-368). */
export function useRerunPreview(runId: string, open: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.rerunPreview(runId),
    queryFn: ({ signal }) => getRerunPreview(client, runId, signal),
    enabled: open,
    subscribed: open,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}
