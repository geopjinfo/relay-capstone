import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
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
import { LIST_POLL_MS } from './polling.js';
import { queryKeys } from './query-keys.js';

const NO_CURSOR: string | null = null;
type Pages = InfiniteData<ApprovalPage, string | null>;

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
  /** When the list was last read, for "waiting 5 min." */
  updatedAt: number;
}

/**
 * The inbox list (REQ-247), a page at a time. Pending is polled like v1's list, oldest first;
 * decided rows only change by someone's decision, so that tab refetches on focus and after a
 * decision, not on a timer. With no status the api lists every status, so the decided tab drops
 * the pending rows itself.
 */
export function useApprovalInbox(status: ApprovalStatus | null): ApprovalInbox {
  const { client } = useApi();
  const pages = useInfiniteQuery({
    queryKey: queryKeys.approvalInbox(status),
    queryFn: ({ pageParam, signal }) => listApprovalPage(client, status, pageParam, signal),
    initialPageParam: NO_CURSOR,
    getNextPageParam: (last: ApprovalPage) => last.next_cursor,
    ...(status === 'pending' ? { refetchInterval: LIST_POLL_MS } : {}),
    refetchOnWindowFocus: true,
  });
  const rows = pages.data?.pages.flatMap((p) => p.approvals) ?? [];
  return {
    isPending: pages.isPending,
    error: pages.isError && !pages.isFetchNextPageError ? pages.error : null,
    isSuccess: pages.isSuccess,
    approvals: status === null ? rows.filter((a) => a.status !== 'pending') : rows,
    hasMore: pages.hasNextPage,
    loadingMore: pages.isFetchingNextPage,
    loadMoreError: pages.isFetchNextPageError ? pages.error : null,
    loadMore: () => {
      if (!pages.isFetchingNextPage) void pages.fetchNextPage();
    },
    updatedAt: pages.dataUpdatedAt,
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
}

function without(data: Pages | undefined, approvalId: string): Pages | undefined {
  if (data === undefined) return undefined;
  return {
    ...data,
    pages: data.pages.map((p) => ({
      ...p,
      approvals: p.approvals.filter((a) => a.id !== approvalId),
    })),
  };
}

/**
 * Approve or reject from the inbox (REQ-247). The row leaves the pending list as soon as the
 * person confirms, before the api answers; a failure puts the list back as it was, while a 409
 * (someone else decided) leaves it out. There's no undo window (REQ-362): the request is sent at
 * once, and it's sent once (`retry: 0`). Every outcome invalidates approvals and runs.
 */
export function useInboxDecision(onOutcome: (outcome: DecisionOutcome) => void) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const key = queryKeys.approvalInbox('pending');
  return useMutation({
    mutationFn: (input: DecisionInput) =>
      decideApproval(client, input.approvalId, input.decision, input.comment),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: key });
      const before = queryClient.getQueryData<Pages>(key);
      queryClient.setQueryData<Pages>(key, (data) => without(data, input.approvalId));
      return { before };
    },
    onSuccess: (response, input) => {
      onOutcome({
        kind: 'decided',
        approvalId: input.approvalId,
        decision: input.decision,
        response,
      });
    },
    onError: (error, input, context) => {
      if (isConflict(error)) {
        onOutcome({ kind: 'already_decided', approvalId: input.approvalId });
        return;
      }
      if (context?.before !== undefined) queryClient.setQueryData<Pages>(key, context.before);
      onOutcome({ kind: 'failed', approvalId: input.approvalId, error });
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.approvals() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.runs() }),
      ]);
    },
  });
}
