import { useInfiniteQuery, useQuery, type UseQueryResult } from '@tanstack/react-query';
import type {
  AuditEvent,
  AuditEventList,
  AuditVerifyResult,
  OrgAuditEvent,
  OrgAuditEventList,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import {
  listAuditEvents,
  listOrgAuditEvents,
  verifyAuditChain,
  type AuditQuery,
  type OrgAuditQuery,
} from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

// The export is a plain link the browser downloads, built from the same filters the list reads.
export { auditExportHref, orgAuditExportHref } from '../api/endpoints.js';

const NO_CURSOR: string | null = null;

export interface AuditHistory<E extends AuditEvent = AuditEvent> {
  isPending: boolean;
  /** The first page's failure; a failed "Load more" is `loadMoreError`. */
  error: unknown;
  isSuccess: boolean;
  events: E[];
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: unknown;
  loadMore: () => void;
}

/**
 * Audit events, newest first, a page at a time (REQ-257). Not polled: the trail is read to look
 * back, and a refetch of every loaded page each few seconds would cost the api for nothing. A
 * focus refetches, as the runs list does.
 */
export function useAuditHistory(query: AuditQuery): AuditHistory {
  const { client } = useApi();
  const pages = useInfiniteQuery({
    queryKey: queryKeys.auditList(JSON.stringify(query)),
    queryFn: ({ pageParam, signal }) => listAuditEvents(client, query, pageParam, signal),
    initialPageParam: NO_CURSOR,
    getNextPageParam: (last: AuditEventList) => last.next_cursor,
  });
  return {
    isPending: pages.isPending,
    error: pages.isError && !pages.isFetchNextPageError ? pages.error : null,
    isSuccess: pages.isSuccess,
    events: pages.data?.pages.flatMap((p) => p.events) ?? [],
    hasMore: pages.hasNextPage,
    loadingMore: pages.isFetchingNextPage,
    loadMoreError: pages.isFetchNextPageError ? pages.error : null,
    loadMore: () => {
      if (!pages.isFetchingNextPage) void pages.fetchNextPage();
    },
  };
}

/** The org's audit events across its workspaces, paged the same way (REQ-735). */
export function useOrgAuditHistory(query: OrgAuditQuery): AuditHistory<OrgAuditEvent> {
  const { client } = useApi();
  const pages = useInfiniteQuery({
    queryKey: queryKeys.orgAuditList(JSON.stringify(query)),
    queryFn: ({ pageParam, signal }) => listOrgAuditEvents(client, query, pageParam, signal),
    initialPageParam: NO_CURSOR,
    getNextPageParam: (last: OrgAuditEventList) => last.next_cursor,
    // A 403 or 404 is an answer about this install, not a blip.
    retry: false,
  });
  return {
    isPending: pages.isPending,
    error: pages.isError && !pages.isFetchNextPageError ? pages.error : null,
    isSuccess: pages.isSuccess,
    events: pages.data?.pages.flatMap((p) => p.events) ?? [],
    hasMore: pages.hasNextPage,
    loadingMore: pages.isFetchingNextPage,
    loadMoreError: pages.isFetchNextPageError ? pages.error : null,
    loadMore: () => {
      if (!pages.isFetchingNextPage) void pages.fetchNextPage();
    },
  };
}

/** The chain check for the same window (REQ-215b); a failure only changes the badge. */
export function useAuditVerify(from: string | null): UseQueryResult<AuditVerifyResult> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.auditVerify(from ?? ''),
    queryFn: ({ signal }) => verifyAuditChain(client, from, signal),
    retry: false,
    refetchOnWindowFocus: false,
  });
}
