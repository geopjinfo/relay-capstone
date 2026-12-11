import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import type {
  AiHealth,
  VersionList,
  Workflow,
  WorkflowDefinition,
  WorkflowDiff,
  WorkflowStats,
  WorkflowSummary,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import {
  getAiHealth,
  getWorkflowDiff,
  getWorkflowStats,
  getWorkflowVersion,
  listVersions,
  listWorkflowPage,
  publishWorkflow,
  rollbackWorkflow,
  type VersionRef,
  type WorkflowFolder,
} from '../api/endpoints.js';
import { POLLED, useLive } from '../app/live.js';
import { COUNTS_POLL_MS, focusRefetch, pollInterval } from './polling.js';
import { queryKeys } from './query-keys.js';

const NO_CURSOR: string | null = null;
const NO_BEFORE: number | null = null;

export interface WorkflowPages {
  isPending: boolean;
  /** The first page's failure; a failed "Load more" is `loadMoreError`. */
  error: unknown;
  isSuccess: boolean;
  workflows: WorkflowSummary[];
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: unknown;
  loadMore: () => void;
}

/**
 * The v2 workflows list (REQ-250): pages of 50, newest first, read on with Load more. Workflows
 * change only when someone edits one, so the list isn't polled; it refetches on focus and after a
 * publish or rollback here.
 */
export function useWorkflowPages(folder?: WorkflowFolder, enabled = true): WorkflowPages {
  const { client } = useApi();
  const pages = useInfiniteQuery({
    queryKey:
      folder === undefined
        ? queryKeys.workflowPages()
        : queryKeys.folderPages(folder.projectId, folder.nested),
    queryFn: ({ pageParam, signal }) => listWorkflowPage(client, pageParam, signal, folder),
    enabled,
    initialPageParam: NO_CURSOR,
    getNextPageParam: (last) => last.next_cursor,
    refetchOnWindowFocus: true,
  });
  // A first read's failure, or a refetch's (on focus or after a publish): either way the rows may
  // be stale, so it shows. A failed Load more is its own error, beside its button.
  const listError = pages.isError && !pages.isFetchNextPageError;
  return {
    isPending: pages.isPending,
    error: listError ? pages.error : null,
    isSuccess: pages.isSuccess,
    workflows: pages.data?.pages.flatMap((p) => p.workflows) ?? [],
    hasMore: pages.hasNextPage,
    loadingMore: pages.isFetchingNextPage,
    loadMoreError: pages.isFetchNextPageError ? pages.error : null,
    loadMore: () => {
      if (!pages.isFetchingNextPage) void pages.fetchNextPage();
    },
  };
}

/**
 * Run stats for the 24 hours before now, per workflow or for one (REQ-250, D-410), refreshed every
 * 30 s like the runs list's counts. A failure only hides the numbers, so it isn't retried.
 */
export function useWorkflowStats(
  workflowId: string | null,
  /** The list asks for runs per hour too, for its bar strip (D-2363). */
  hourly = false,
): UseQueryResult<WorkflowStats> {
  const { client } = useApi();
  const live = useLive();
  return useQuery({
    queryKey: queryKeys.workflowStats(workflowId, hourly),
    queryFn: ({ signal }) => getWorkflowStats(client, workflowId, signal, hourly),
    refetchInterval: (query) => pollInterval(COUNTS_POLL_MS, live, query.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
    retry: false,
  });
}

/**
 * Each ai step's outcomes over the last 7 days (REQ-376). Read once per visit: it changes over
 * hours, and a failure only hides the panel's numbers, so it isn't retried.
 */
export function useAiHealth(workflowId: string, enabled: boolean): UseQueryResult<AiHealth> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiHealth(workflowId),
    queryFn: ({ signal }) => getAiHealth(client, workflowId, signal),
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/** Version history, newest first, read on with Load more (REQ-221). */
export function useVersions(workflowId: string) {
  const { client } = useApi();
  return useInfiniteQuery({
    queryKey: queryKeys.versions(workflowId),
    queryFn: ({ pageParam, signal }) => listVersions(client, workflowId, pageParam, signal),
    initialPageParam: NO_BEFORE,
    getNextPageParam: (last: VersionList) => last.next_before,
  });
}

/** A published version's definition, read once (versions never change); off while not wanted. */
export function useVersionDefinition(
  workflowId: string,
  version: number | null,
): UseQueryResult<WorkflowDefinition> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.workflowVersion(workflowId, version ?? 0),
    queryFn: async ({ signal }) =>
      (await getWorkflowVersion(client, workflowId, version ?? 0, signal)).definition,
    enabled: version !== null,
    staleTime: Infinity,
    gcTime: Infinity,
  });
}

/** The diff between two refs; off while they're the same or not chosen yet. */
export function useWorkflowDiff(
  workflowId: string,
  from: VersionRef | null,
  to: VersionRef | null,
): UseQueryResult<WorkflowDiff> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.workflowDiff(workflowId, String(from), String(to)),
    queryFn: ({ signal }) => getWorkflowDiff(client, workflowId, from ?? 1, to ?? 1, signal),
    enabled: from !== null && to !== null && from !== to,
  });
}

/** What a version change does: publish the draft, or roll back to a version. */
export type VersionAction = { kind: 'publish' } | { kind: 'rollback'; version: number };

/**
 * Publish and rollback (REQ-250). Either answers the workflow as it now stands, which goes
 * straight into the detail's cache; the history, any diff and the list are read again, since
 * each now has a new version or status.
 */
export function useVersionAction(
  workflowId: string,
): UseMutationResult<Workflow, unknown, VersionAction> {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (action: VersionAction) =>
      action.kind === 'publish'
        ? publishWorkflow(client, workflowId)
        : rollbackWorkflow(client, workflowId, action.version),
    onSuccess: async (workflow) => {
      queryClient.setQueryData(queryKeys.workflow(workflowId), workflow);
      // Either action leaves the stored draft equal to what serves (rollback replaces it), so the
      // history says so at once rather than offer a publish until it reads again.
      queryClient.setQueryData<InfiniteData<VersionList, number | null>>(
        queryKeys.versions(workflowId),
        (data) =>
          data === undefined
            ? data
            : { ...data, pages: data.pages.map((p) => ({ ...p, draft_changed: false })) },
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.versions(workflowId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.workflowDiffs(workflowId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.workflowPages() }),
        // Only v1's list key: a prefix match would also refetch the detail set just above.
        queryClient.invalidateQueries({ queryKey: queryKeys.workflows(), exact: true }),
      ]);
    },
  });
}

/**
 * The undo toast's way back after a publish or rollback: roll back to the version that served
 * before. The toast then rereads the workflow, its history and diffs, and both lists (REQ-362).
 */
export function useRollbackUndo(workflowId: string) {
  const { client } = useApi();
  return {
    rollBackTo: (version: number) => rollbackWorkflow(client, workflowId, version),
    refreshKeys: [
      queryKeys.workflow(workflowId),
      queryKeys.versions(workflowId),
      queryKeys.workflowDiffs(workflowId),
      queryKeys.workflowPages(),
      queryKeys.workflows(),
    ],
  };
}
