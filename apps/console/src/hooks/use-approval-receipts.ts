import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { ApprovalReceiptChain, Run } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { fromThisWorkspace } from '../app/query-client.js';
import { getApprovalReceipts } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

/** The run's gate steps that are past waiting: each decided one may have added a link. */
export function decidedGates(run: Pick<Run, 'steps'>): number {
  return run.steps.filter((s) => s.approval_id !== null && s.status !== 'waiting').length;
}

/**
 * A run's approval receipt chain (REQ-383). Keyed by how many gates are past waiting, so the
 * polled run reads it again only when a decision has landed, someone else's included.
 */
export function useApprovalReceipts(
  run: Pick<Run, 'run_id' | 'steps'>,
  enabled: boolean,
): UseQueryResult<ApprovalReceiptChain> {
  const { client } = useApi();
  const cache = useQueryClient();
  return useQuery({
    queryKey: queryKeys.approvalReceipts(run.run_id, decidedGates(run)),
    queryFn: ({ signal }) => getApprovalReceipts(client, run.run_id, signal),
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    placeholderData: (previous, query) => (fromThisWorkspace(cache, query) ? previous : undefined),
  });
}
