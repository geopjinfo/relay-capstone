import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiClient } from '../../api/api-fetch.js';
import {
  addDemoVisitor,
  decideDemoRun,
  getDemoRun,
  listDemoRuns,
  listDemoWorkflows,
  startDemoRun,
} from '../../api/demo-endpoints.js';
import type { VisitorStore } from '../../api/demo-visitor-store.js';
import { isTerminal, RUN_POLL_MS } from '../../hooks/polling.js';

// The hosted trial's reads and writes (REQ-486), on the visitor's own client.
const key = (part: string, id?: string) => ['try', part, id];

export function useJoinTrial(client: ApiClient, visitors: VisitorStore) {
  return useMutation({
    mutationFn: () => addDemoVisitor(client),
    onSuccess: (visitor) => {
      visitors.setVisitor(visitor.token, visitor.expires_at);
    },
  });
}

export function useDemoWorkflows(client: ApiClient) {
  return useQuery({
    queryKey: key('workflows'),
    queryFn: ({ signal }) => listDemoWorkflows(client, signal),
  });
}

export function useStartDemoRun(
  client: ApiClient,
  workflowId: string,
  onStarted: (runId: string) => void,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: Record<string, unknown>) => startDemoRun(client, workflowId, input),
    onSuccess: async (queued) => {
      onStarted(queued.run_id);
      await queryClient.invalidateQueries({ queryKey: key('runs') });
    },
  });
}

/** The visitor's runs, polled while any of them is still going. */
export function useDemoRuns(client: ApiClient) {
  return useQuery({
    queryKey: key('runs'),
    queryFn: ({ signal }) => listDemoRuns(client, signal),
    refetchInterval: (q) =>
      q.state.data?.runs.some((r) => !isTerminal(r.status)) === true ? RUN_POLL_MS : false,
  });
}

/** One run with its steps, polled until it ends. */
export function useDemoRun(client: ApiClient, runId: string) {
  return useQuery({
    queryKey: key('run', runId),
    queryFn: ({ signal }) => getDemoRun(client, runId, signal),
    refetchInterval: (q) =>
      q.state.data !== undefined && isTerminal(q.state.data.status) ? false : RUN_POLL_MS,
  });
}

export function useDecideDemoRun(client: ApiClient, runId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (decision: 'approve' | 'reject') => decideDemoRun(client, runId, decision),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: ['try'] });
    },
  });
}
