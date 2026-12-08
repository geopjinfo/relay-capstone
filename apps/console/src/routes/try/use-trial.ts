import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, type ApiClient } from '../../api/api-fetch.js';
import {
  addDemoVisitor,
  decideDemoRun,
  getChaosStats,
  getDemoRecovery,
  getDemoRun,
  killDemoWorker,
  listDemoRuns,
  listDemoWorkflows,
  recoverDemoRun,
  startDemoRun,
  startEmailOutage,
} from '../../api/demo-endpoints.js';
import type { VisitorStore } from '../../api/demo-visitor-store.js';
import {
  IDLE_POLL_MS,
  isTerminal,
  LIST_POLL_MS,
  MAX_BACKOFF_MS,
  RUN_POLL_MS,
} from '../../hooks/polling.js';

// The hosted trial's reads and writes (REQ-486), on the visitor's own client.
const key = (part: string, id?: string) => ['try', part, id];

/**
 * A visitor tab has no live feed or pause, so it polls on its own terms: the base while work is
 * moving, slower while a run only waits for a decision, and backing off while polls fail.
 */
export function trialPoll(
  base: number,
  state: { status: 'pending' | 'error' | 'success' },
  idle: boolean,
): number {
  if (state.status === 'error') return Math.min(base * 4, MAX_BACKOFF_MS);
  return idle ? Math.max(base, IDLE_POLL_MS) : base;
}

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
    refetchInterval: (q) => {
      const open = q.state.data?.runs.filter((r) => !isTerminal(r.status)) ?? [];
      if (q.state.status === 'success' && open.length === 0) return false;
      return trialPoll(
        LIST_POLL_MS,
        q.state,
        open.length > 0 && open.every((r) => r.status === 'waiting_approval'),
      );
    },
  });
}

/** One run with its steps, polled until it ends. */
export function useDemoRun(client: ApiClient, runId: string) {
  return useQuery({
    queryKey: key('run', runId),
    queryFn: ({ signal }) => getDemoRun(client, runId, signal),
    refetchInterval: (q) => {
      const status = q.state.data?.status;
      if (status !== undefined && isTerminal(status)) return false;
      return trialPoll(RUN_POLL_MS, q.state, status === 'waiting_approval');
    },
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

/** How often the chaos counters refresh: the controller reads the ledger at most this often. */
export const CHAOS_POLL_MS = 5_000;

/**
 * The chaos demo's counters (REQ-490). A 404 means this server has no chaos demo, which is an
 * answer, not a failure: the query stops and the page leaves the panel out.
 */
export function useChaosStats(client: ApiClient) {
  return useQuery({
    queryKey: key('chaos'),
    queryFn: ({ signal }) => getChaosStats(client, signal),
    retry: false,
    refetchInterval: (q) => chaosPoll(q.state),
  });
}

/** Every 5 s, backing off while failing; never again once the server says it has no demo. */
export function chaosPoll(state: {
  status: 'pending' | 'error' | 'success';
  error: unknown;
}): number | false {
  if (state.error instanceof ApiError && state.error.status === 404) return false;
  return trialPoll(CHAOS_POLL_MS, state, false);
}

export function useKillWorker(client: ApiClient, runId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => killDemoWorker(client, runId),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: ['try'] });
    },
  });
}

/** The recovery plan for a failed run (REQ-585), read fresh whenever the run is shown failed. */
export function useDemoRecoveryPlan(client: ApiClient, runId: string, enabled: boolean) {
  return useQuery({
    queryKey: key('recovery', runId),
    queryFn: ({ signal }) => getDemoRecovery(client, runId, signal),
    enabled,
    retry: false,
    staleTime: 0,
  });
}

/** Sent once, never retried: a retry after a lost answer gets the same child anyway. */
export function useRecoverDemoRun(client: ApiClient, runId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => recoverDemoRun(client, runId),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: ['try'] });
    },
  });
}

export function useEmailOutage(client: ApiClient) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => startEmailOutage(client),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: key('chaos') });
    },
  });
}
