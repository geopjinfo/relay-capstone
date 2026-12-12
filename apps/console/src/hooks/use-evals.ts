import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type UseInfiniteQueryResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import type {
  EvalRunComparison,
  EvalRunDetail,
  EvalSchedule,
  EvalSuite,
  EvalSuiteList,
  EvalSuiteSave,
  EvalRunList,
} from '@relay/contract';
import { useEffect, useRef } from 'react';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { POLLED, useLive } from '../app/live.js';
import {
  cancelEvalRun,
  compareEvalRuns,
  getEvalRun,
  getEvalSchedule,
  getEvalSuite,
  listEvalRuns,
  listEvalSuites,
  saveEvalSuite,
  startEvalRun,
} from '../api/eval-suites.js';
import { focusRefetch, LIST_POLL_MS, pollInterval } from './polling.js';
import { queryKeys } from './query-keys.js';

/** How often an unfinished run is read again while it's on screen. */
export const EVAL_POLL_MS = 2_000;

const active = (state: string | undefined): boolean => state === 'queued' || state === 'running';

/** A 4xx other than 408 and 429 won't change by asking again (REQ-036). */
function permanent(error: unknown): boolean {
  const status = error instanceof ApiError ? error.status : null;
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function useEvalSuites(): UseQueryResult<EvalSuiteList> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.evalSuites(),
    queryFn: ({ signal }) => listEvalSuites(client, signal),
  });
}

export function useEvalSuite(name: string): UseQueryResult<EvalSuite> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.evalSuite(name),
    queryFn: ({ signal }) => getEvalSuite(client, name, signal),
  });
}

/**
 * Run `id` against `against` (REQ-501); off until one is picked. Read again while either is
 * still going, so the diff fills in as cases land; a failed read waits four times as long, and
 * a 4xx stops it.
 */
export function useEvalCompare(
  id: string,
  against: string | null,
): UseQueryResult<EvalRunComparison> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.evalCompare(id, against ?? ''),
    queryFn: ({ signal }) => compareEvalRuns(client, id, against ?? '', signal),
    enabled: against !== null,
    refetchInterval: (query) => {
      const c = query.state.data;
      if (c === undefined || !(active(c.base.state) || active(c.head.state))) return false;
      if (query.state.status !== 'error') return EVAL_POLL_MS;
      return permanent(query.state.error) ? false : EVAL_POLL_MS * 4;
    },
  });
}

/**
 * The suite's schedule (REQ-500); null when it has none. Read again like a list, since a worker's
 * fire or an api save changes it; a fire that queued a new run reloads the run list too.
 */
export function useEvalSchedule(suite: string): UseQueryResult<EvalSchedule | null> {
  const { client } = useApi();
  const cache = useQueryClient();
  const live = useLive();
  const query = useQuery({
    queryKey: queryKeys.evalSchedule(suite),
    queryFn: ({ signal }) => getEvalSchedule(client, suite, signal),
    refetchInterval: (q) => pollInterval(LIST_POLL_MS, live, q.state),
    refetchOnWindowFocus: focusRefetch(live),
    refetchOnReconnect: focusRefetch(live),
    meta: POLLED,
  });
  const lastRun = query.data?.last_run_id;
  const seen = useRef<{ suite: string; lastRun: string | null } | null>(null);
  useEffect(() => {
    if (lastRun === undefined) return;
    const before = seen.current;
    seen.current = { suite, lastRun };
    if (before !== null && before.suite === suite && before.lastRun !== lastRun) {
      void cache.invalidateQueries({ queryKey: queryKeys.evalRuns(suite) });
    }
  }, [cache, lastRun, suite]);
  return query;
}

const initialCursor: string | null = null;

/**
 * The suite's runs, newest first, as one list of every page loaded so far; `next_cursor` is the
 * last page's. Read again (all loaded pages) while any run in them is still going.
 */
export function useEvalRuns(suite: string): UseInfiniteQueryResult<EvalRunList> {
  const { client } = useApi();
  return useInfiniteQuery({
    queryKey: queryKeys.evalRuns(suite),
    queryFn: ({ pageParam, signal }) => listEvalRuns(client, suite, pageParam, signal),
    initialPageParam: initialCursor,
    getNextPageParam: (last: EvalRunList) => last.next_cursor,
    select: (data): EvalRunList => ({
      runs: data.pages.flatMap((p) => p.runs),
      next_cursor: data.pages[data.pages.length - 1]?.next_cursor ?? null,
    }),
    refetchInterval: (query) =>
      query.state.data?.pages.some((p) => p.runs.some((r) => active(r.state))) === true
        ? EVAL_POLL_MS
        : false,
  });
}

/** One run with its summary, read again until it finishes. */
export function useEvalRun(id: string): UseQueryResult<EvalRunDetail> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.evalRun(id),
    queryFn: ({ signal }) => getEvalRun(client, id, signal),
    // Not after a failed read: the last good answer may still say running.
    refetchInterval: (query) =>
      query.state.status !== 'error' && active(query.state.data?.state) ? EVAL_POLL_MS : false,
  });
}

/** Start and cancel; each refreshes the suite's run list (and the audit log, which records both). */
export function useEvalRunActions(suite: string) {
  const { client } = useApi();
  const cache = useQueryClient();
  const changed = async (of: string = suite): Promise<void> => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.evalRuns(of) }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  };
  const start = useMutation({
    mutationFn: () => startEvalRun(client, suite),
    onSuccess: () => changed(),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => cancelEvalRun(client, id),
    onSuccess: async (run) => {
      // The run's own suite, which the answer names, so its list is the one refreshed.
      await Promise.all([
        changed(run.suite),
        cache.invalidateQueries({ queryKey: queryKeys.evalRun(run.id) }),
      ]);
    },
  });
  return { start, cancel };
}

/** Saves a suite's next version (D-2976); the list, the suite and the audit log read again. */
export function useSaveEvalSuite() {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (save: { name: string; body: EvalSuiteSave }) =>
      saveEvalSuite(client, save.name, save.body),
    onSuccess: async (saved) => {
      cache.setQueryData(queryKeys.evalSuite(saved.name), saved);
      await Promise.all([
        cache.invalidateQueries({ queryKey: queryKeys.evalSuites(), exact: true }),
        cache.invalidateQueries({ queryKey: queryKeys.audit() }),
      ]);
    },
  });
}
