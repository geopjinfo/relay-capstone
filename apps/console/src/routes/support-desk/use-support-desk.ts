import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../../api/api-context.js';
import { staysInWorkspace } from '../../app/query-client.js';
import {
  decideApproval,
  getApproval,
  getRun,
  triggerWorkflow,
  type Decision,
} from '../../api/endpoints.js';
import { isTerminal, RUN_POLL_MS } from '../../hooks/polling.js';
import {
  Context,
  Eval,
  PREFIX,
  stillCurrent,
  TicketList,
  triages as triageState,
  WORKFLOW,
} from './data.js';

const key = (part: string, id?: string | null) => ['support-desk', part, id];
const TRIGGER = ['support-desk', 'trigger'];

/** The latest TrustDesk evaluation report (REQ-548), reread each time the tab opens. */
export function useDeskEval() {
  const { client } = useApi();
  const query = useQuery({
    queryKey: key('eval'),
    queryFn: async ({ signal }) =>
      Eval.parse((await client.request<unknown>(`${PREFIX}/eval`, { signal })).body),
    refetchOnMount: 'always',
    staleTime: Infinity,
  });
  return query;
}

/** One ticket's masked context. */
export function useTicketContext(id: string) {
  const { client } = useApi();
  const ticket = useQuery({
    queryKey: key('context', id),
    queryFn: async ({ signal }) =>
      Context.parse(
        (
          await client.request<unknown>(`${PREFIX}/tickets/${encodeURIComponent(id)}/context`, {
            signal,
          })
        ).body,
      ),
  });
  return ticket;
}

/** A page of tickets after `cursor`. */
export function useTickets(cursor: string | undefined) {
  const { client } = useApi();
  const tickets = useQuery({
    queryKey: key('tickets', cursor),
    queryFn: async ({ signal }) => {
      const query = cursor === undefined ? '' : `?after=${encodeURIComponent(cursor)}`;
      return TicketList.parse(
        (await client.request<unknown>(`${PREFIX}/tickets${query}`, { signal })).body,
      );
    },
  });
  return tickets;
}

/**
 * Starts triage for a ticket, one at a time: the lock is keyed in the query client, so it holds
 * across remounts. The idempotency key is saved before the call, so a retry after a lost response
 * reuses it (REQ-548).
 */
export function useTriage() {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const triages = useQuery(triageState).data;
  const starting = useIsMutating({ mutationKey: TRIGGER }) > 0;
  const record = (ticketId: string, entry: { idempotencyKey: string; runId?: string }) =>
    queryClient.setQueryData(triageState.queryKey, (previous) =>
      new Map(previous).set(ticketId, entry),
    );
  const triage = useMutation({
    mutationKey: TRIGGER,
    // Recorded here, not in onSuccess, so the run lands even if the page unmounted meanwhile.
    mutationFn: async (ticketId: string) => {
      const current = stillCurrent(queryClient, TRIGGER);
      const stays = staysInWorkspace(queryClient);
      const saved = queryClient.getQueryData(triageState.queryKey)?.get(ticketId);
      const idempotencyKey = saved?.idempotencyKey ?? crypto.randomUUID();
      record(ticketId, { idempotencyKey });
      const { run_id } = await triggerWorkflow(
        client,
        WORKFLOW,
        { ticket_id: ticketId },
        idempotencyKey,
      );
      if (current() && stays()) record(ticketId, { idempotencyKey, runId: run_id });
      return run_id;
    },
  });
  function start(ticketId: string): void {
    if (queryClient.isMutating({ mutationKey: TRIGGER }) > 0) return;
    if (triages.get(ticketId)?.runId !== undefined) return;
    triage.mutate(ticketId);
  }
  return { triages, starting, triage, start };
}

/** A reply gate's approval for one run, polled while pending, and the decision on it. */
export function useReplyDecision(id: string, runId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const key = ['support-desk', 'decision', id, runId];
  // Switching tickets remounts this card, so the lock lives in the query client, by approval.
  const mutationKey = ['support-desk', 'decide', id];
  const deciding = useIsMutating({ mutationKey }) > 0;
  const approval = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const data = await getApproval(client, id, signal);
      if (data.run_id !== runId) throw new Error('Approval belongs to another run');
      return data;
    },
    refetchInterval: (query) => (query.state.data?.status === 'pending' ? RUN_POLL_MS : false),
  });
  const decision = useMutation({
    mutationKey,
    // Cache updates live here, not in onSuccess, so they land even if the card unmounted.
    mutationFn: async (action: Decision) => {
      const current = stillCurrent(queryClient, mutationKey);
      const stays = staysInWorkspace(queryClient);
      try {
        const result = await decideApproval(
          client,
          id,
          action,
          undefined,
          approval.data?.context_sha256,
        );
        if (!current() || !stays()) return result;
        // A poll started by a remount could still answer "pending" over the decision.
        await queryClient.cancelQueries({ queryKey: key });
        queryClient.setQueryData(key, result);
        void queryClient.invalidateQueries({ queryKey: ['support-desk', 'run', runId] });
        return result;
      } catch (err) {
        if (current()) void queryClient.invalidateQueries({ queryKey: key });
        throw err;
      }
    },
  });
  function submit(action: Decision): void {
    if (queryClient.isMutating({ mutationKey }) > 0) return;
    if (decision.isSuccess || approval.data?.status !== 'pending') return;
    decision.mutate(action);
  }
  return { approval, decision, deciding, submit };
}

/** A triage run, polled until it ends. */
export function useTriageRun(runId: string) {
  const { client } = useApi();
  const query = useQuery({
    queryKey: ['support-desk', 'run', runId],
    queryFn: ({ signal }) => getRun(client, runId, signal),
    refetchInterval: ({ state }) =>
      state.data && isTerminal(state.data.status) ? false : RUN_POLL_MS,
  });
  return query;
}
