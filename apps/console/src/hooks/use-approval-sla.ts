import { useQuery } from '@tanstack/react-query';
import type { PendingApprovalSla } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getApprovalSla, getApprovalStats } from '../api/endpoints.js';
import { approvalPoliciesEnabled, useBootFlags } from './use-profile.js';
import { queryKeys } from './query-keys.js';

/** Deadlines move by the minute, not the second; a decision refetches it anyway (same prefix). */
const SLA_POLL_MS = 60_000;

export interface GateSla {
  readonly gates: ReadonlyMap<string, PendingApprovalSla>;
  /** When the read last answered: the clock due chips count from, moving with each poll. */
  readonly at: number;
}

/**
 * Each pending gate's due time and pinned policy, by approval id (REQ-489, D-2464). Null while
 * policies are off or the read hasn't answered, so callers show what they showed before.
 */
export function useApprovalSla(): GateSla | null {
  const { client } = useApi();
  const on = approvalPoliciesEnabled(useBootFlags());
  const query = useQuery({
    queryKey: queryKeys.approvalSla(),
    queryFn: ({ signal }) => getApprovalSla(client, signal),
    enabled: on,
    refetchInterval: SLA_POLL_MS,
    select: (res) => new Map(res.pending.map((g) => [g.approval_id, g])),
  });
  return on && query.data !== undefined ? { gates: query.data, at: query.dataUpdatedAt } : null;
}

/** Median seconds from gate open to decision, by workflow, over 30 days (REQ-489, D-2464). */
export function useDecisionMedians(): ReadonlyMap<string, number> | null {
  const { client } = useApi();
  const on = approvalPoliciesEnabled(useBootFlags());
  const query = useQuery({
    queryKey: queryKeys.approvalStats(),
    queryFn: ({ signal }) => getApprovalStats(client, signal),
    enabled: on,
    staleTime: 5 * 60_000,
    select: (res) =>
      new Map(
        res.workflows.flatMap((w) =>
          w.median_seconds === null ? [] : [[w.workflow_id, w.median_seconds] as const],
        ),
      ),
  });
  return on ? (query.data ?? null) : null;
}
