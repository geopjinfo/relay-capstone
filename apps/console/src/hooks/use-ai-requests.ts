import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AiCaptureUpdate,
  AiRequestContent,
  AiRequestEntry,
  AiRequestList,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import {
  getAiCapture,
  getAiRequestContent,
  listAiRequests,
  setAiCapture,
} from '../api/ai-requests.js';
import { queryKeys } from './query-keys.js';

export interface AiRequestHistory {
  isPending: boolean;
  /** The first page's failure; a failed "Load more" is `loadMoreError`. */
  error: unknown;
  isSuccess: boolean;
  requests: AiRequestEntry[];
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: unknown;
  loadMore: () => void;
}

const NO_CURSOR: string | null = null;

/**
 * The gateway's calls, newest first, a page at a time (REQ-419). Not polled and not refetched
 * on focus: each refetch reads every loaded page through the api and the gateway.
 */
export function useAiRequests(params: URLSearchParams): AiRequestHistory {
  const { client } = useApi();
  const pages = useInfiniteQuery({
    queryKey: queryKeys.aiRequests(params.toString()),
    queryFn: ({ pageParam, signal }) => listAiRequests(client, params, pageParam, signal),
    initialPageParam: NO_CURSOR,
    getNextPageParam: (last: AiRequestList) => last.next_cursor,
    refetchOnWindowFocus: false,
  });
  return {
    isPending: pages.isPending,
    error: pages.isError && !pages.isFetchNextPageError ? pages.error : null,
    isSuccess: pages.isSuccess,
    requests: pages.data?.pages.flatMap((p) => p.requests) ?? [],
    hasMore: pages.hasNextPage,
    loadingMore: pages.isFetchingNextPage,
    loadMoreError: pages.isFetchNextPageError ? pages.error : null,
    loadMore: () => {
      if (!pages.isFetchingNextPage) void pages.fetchNextPage();
    },
  };
}

/**
 * This workspace's capture setting on the gateway (REQ-424), read only for owners and admins:
 * anyone else gets a 403, and an api from before part five a 404 outside the default workspace.
 * The default retry never repeats a 4xx.
 */
export function useAiCapture(enabled: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiCapture(),
    queryFn: ({ signal }) => getAiCapture(client, signal),
    enabled,
    // Read again on every visit, so the panel never stands on another page's answer.
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });
}

/** Changes capture and keeps the page on the gateway's answer, not on what was asked. */
export function useSetAiCapture() {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (change: AiCaptureUpdate) => setAiCapture(client, change),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.aiCapture(), res.after);
    },
  });
}

export type ContentState =
  | { kind: 'loading' }
  | { kind: 'missing' }
  | { kind: 'failed'; error: unknown }
  | { kind: 'shown'; content: AiRequestContent };

/**
 * A row's stored text, read on its "Show prompt" click and dropped on "Hide prompt" (REQ-424).
 * The read starts in the click, never in an effect, so each audited read is one an admin asked for.
 */
export function useCallContent(requestId: string) {
  const { client } = useApi();
  const [state, setState] = useState<ContentState | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );
  const show = (): void => {
    const c = new AbortController();
    controller.current = c;
    setState({ kind: 'loading' });
    getAiRequestContent(client, requestId, c.signal).then(
      (content) => {
        if (!c.signal.aborted) setState({ kind: 'shown', content });
      },
      (error: unknown) => {
        if (c.signal.aborted) return;
        setState(
          error instanceof ApiError && error.status === 404
            ? { kind: 'missing' }
            : { kind: 'failed', error },
        );
      },
    );
  };
  const hide = (): void => {
    controller.current?.abort();
    controller.current = null;
    setState(null);
  };
  return { state, show, hide };
}
