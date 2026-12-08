import { useState } from 'react';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import type { Approval, ApprovalPage, ApprovalStatus, RunOverview, Step } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import {
  decideApproval,
  getApproval,
  getRunStep,
  getRunSummary,
  listApprovalPage,
  type Decision,
} from '../api/endpoints.js';
import { isConflict, type DecisionOutcome } from './use-approvals.js';
import { POLLED, useLive } from '../app/live.js';
import { focusRefetch, LIST_POLL_MS, pollInterval } from './polling.js';
import { queryKeys } from './query-keys.js';

export interface ApprovalInbox {
  isPending: boolean;
  /** The first page's failure; a failed "Load more" is `loadMoreError`. */
  error: unknown;
  isSuccess: boolean;
  approvals: Approval[];
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: unknown;
  loadMore: () => void;
  /** When the first page was last read, for "waiting 5 min." */
  updatedAt: number;
}

interface Frozen {
  cursor: string;
  /** The first page as it stood when "Load more" was pressed. */
  rows: Approval[];
}

/**
 * The inbox list (REQ-247), split like the runs list (SAD 5.3): the first page is live, polled
 * every 5 s on the pending tab like v1's list; "Load more" freezes it and reads later pages from
 * its cursor, never polled, so a poll costs one request however far the list was read. Live rows
 * win where they overlap. Decided rows only change by someone's decision, so that tab refetches
 * on focus and after a decision, not on a timer. With no status the api lists every status, so
 * the decided tab drops the pending rows itself.
 */
export function useApprovalInbox(status: ApprovalStatus | null): ApprovalInbox {
  const { client } = useApi();
  const live = useLive();
  const first = useQuery({
    queryKey: queryKeys.approvalInbox(status),
    queryFn: ({ signal }) => listApprovalPage(client, status, null, signal),
    refetchInterval: (query) =>
      status === 'pending' ? pollInterval(LIST_POLL_MS, live, query.state) : false,
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    ...(status === 'pending' ? { meta: POLLED } : {}),
  });
  const [frozen, setFrozen] = useState<Frozen | null>(null);
  const older = useInfiniteQuery({
    queryKey: queryKeys.approvalInboxOlder(status, frozen?.cursor ?? null),
    queryFn: ({ pageParam, signal }) => listApprovalPage(client, status, pageParam, signal),
    initialPageParam: frozen?.cursor ?? null,
    getNextPageParam: (last: ApprovalPage) => last.next_cursor,
    enabled: frozen !== null,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const seen = new Set<string>();
  const rows: Approval[] = [];
  for (const a of [
    ...(first.data?.approvals ?? []),
    ...(frozen?.rows ?? []),
    ...(older.data?.pages.flatMap((p) => p.approvals) ?? []),
  ]) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    if (status === null && a.status === 'pending') continue;
    rows.push(a);
  }
  // Before the first older page arrives, or after it failed, the button stays so it can retry.
  const hasMore =
    frozen === null
      ? (first.data?.next_cursor ?? null) !== null
      : older.data === undefined || older.hasNextPage;
  return {
    isPending: first.isPending,
    error: first.error,
    isSuccess: first.isSuccess,
    approvals: rows,
    hasMore,
    loadingMore: older.isFetching,
    loadMoreError: older.error,
    loadMore: () => {
      if (older.isFetching) return;
      if (frozen === null) {
        const cursor = first.data?.next_cursor ?? null;
        if (cursor !== null && first.data) setFrozen({ cursor, rows: first.data.approvals });
        return;
      }
      void (older.data === undefined ? older.refetch() : older.fetchNextPage());
    },
    updatedAt: first.dataUpdatedAt,
  };
}

/**
 * One approval a link names that the loaded list doesn't hold: decided since, past the first
 * page, or on the other tab (REQ-227). Disabled while the list has it.
 */
export function useApproval(approvalId: string | null): UseQueryResult<Approval> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.approval(approvalId ?? ''),
    queryFn: ({ signal }) => getApproval(client, approvalId ?? '', signal),
    enabled: approvalId !== null,
    refetchOnWindowFocus: false,
  });
}

/** The run behind an approval, without step payloads: its trigger input (REQ-227). */
export function useRunSummary(runId: string): UseQueryResult<RunOverview> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.runSummary(runId),
    queryFn: ({ signal }) => getRunSummary(client, runId, signal),
    refetchOnWindowFocus: false,
  });
}

/** One finished step in full; a finished step never changes, so it's read once. */
export function useRunStep(runId: string, stepSeq: number | null): UseQueryResult<Step> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.runStep(runId, stepSeq ?? 0),
    queryFn: ({ signal }) => getRunStep(client, runId, stepSeq ?? 0, signal),
    enabled: stepSeq !== null,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

export interface DecisionInput {
  approvalId: string;
  decision: Decision;
  /** Trimmed; undefined sends no body. */
  comment: string | undefined;
  /** The hash of the approval as shown (REQ-383); undefined when the api served none. */
  contextSha256: string | undefined;
}

/**
 * Approve or reject from the inbox (REQ-247). The page keeps the row out of its list while the
 * request is out (its `sending` set), so a poll can't bring it back; this hook only sends it.
 * There's no undo window (REQ-362): the request goes at once, and once (`retry: 0`). Every
 * outcome invalidates approvals and runs.
 */
export function useInboxDecision(onOutcome: (outcome: DecisionOutcome) => void) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: DecisionInput) =>
      decideApproval(client, input.approvalId, input.decision, input.comment, input.contextSha256),
    onSuccess: (response, input) => {
      onOutcome({
        kind: 'decided',
        approvalId: input.approvalId,
        decision: input.decision,
        response,
      });
    },
    onError: (error, input) => {
      onOutcome(
        isConflict(error)
          ? { kind: 'already_decided', approvalId: input.approvalId }
          : { kind: 'failed', approvalId: input.approvalId, error },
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
