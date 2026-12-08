import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { Approval, ApprovalList, DecisionResponse } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { decideApproval, listPendingApprovals, type Decision } from '../api/endpoints.js';
import { POLLED, useLive } from '../app/live.js';
import { focusRefetch, LIST_POLL_MS, pollInterval } from './polling.js';
import { queryKeys } from './query-keys.js';

export function usePendingApprovals(): UseQueryResult<ApprovalList> {
  const { client } = useApi();
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.pendingApprovals(),
    queryFn: ({ signal }) => listPendingApprovals(client, signal),
    refetchInterval: (query) => pollInterval(LIST_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
  });
}

export type DecisionOutcome =
  | { kind: 'decided'; approvalId: string; decision: Decision; response: DecisionResponse }
  | { kind: 'already_decided'; approvalId: string }
  | { kind: 'failed'; approvalId: string; error: unknown };

/**
 * A 409 means someone already decided; that's an outcome to report, not a failure (REQ-034).
 * A changed context (REQ-383) decided nothing, so it stays a failure the reader can act on.
 */
export function isConflict(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 409 && error.code !== 'approval_context_mismatch'
  );
}

/**
 * One mutation per row. Every outcome invalidates runs and approvals, so no screen keeps the
 * old status (REQ-036); the QueryClient default of `retry: 0` sends each click once.
 */
export function useDecideApproval(
  approval: Pick<Approval, 'id' | 'context_sha256'>,
  onOutcome: (outcome: DecisionOutcome) => void,
) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const approvalId = approval.id;
  return useMutation({
    mutationFn: (decision: Decision) =>
      decideApproval(client, approvalId, decision, undefined, approval.context_sha256),
    onSuccess: (response, decision) => {
      onOutcome({ kind: 'decided', approvalId, decision, response });
    },
    onError: (error) => {
      onOutcome(
        isConflict(error)
          ? { kind: 'already_decided', approvalId }
          : { kind: 'failed', approvalId, error },
      );
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.approvals() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.runs() }),
      ]);
    },
  });
}
