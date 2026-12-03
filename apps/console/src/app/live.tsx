import { useQueryClient, type Query } from '@tanstack/react-query';
import {
  createContext,
  use,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useApi } from '../api/api-context.js';
import { followRunEvents, type RunFeedStatus } from '../api/run-events.js';
import { queryKeys } from '../hooks/query-keys.js';

/** The signed-in tab’s live updates can be paused (WCAG 2.2.2). */
export interface Live {
  paused: boolean;
  feed: RunFeedStatus;
  setPaused: (paused: boolean) => void;
}

const LiveContext = createContext<Live | null>(null);

/** Polling hooks mark their queries so a resume refetches those and nothing else. */
export const POLLED = { polled: true } as const;

const REFRESH_BATCH_MS = 250;

interface RefreshTargets {
  runs: Set<string>;
  workflows: Set<string>;
}

function affectedRunQuery(query: Query, targets: RefreshTargets | undefined): boolean {
  const [root, kind, scope] = query.queryKey;
  if (root !== queryKeys.runs()[0]) return false;
  switch (kind) {
    case 'detail':
      return targets === undefined || (typeof scope === 'string' && targets.runs.has(scope));
    case 'list':
      return (
        targets === undefined ||
        scope === null ||
        (typeof scope === 'string' && targets.workflows.has(scope))
      );
    case 'overview':
      return true;
    default:
      return false;
  }
}

/**
 * Mounted only for a signed-in session, so a token tab has no `Live` and polls exactly like v1.
 * Resuming refetches the polled queries on screen at once rather than at the next tick; frozen
 * "Load more" pages are not polled, so they are left alone.
 */
export function LiveProvider(props: { children: ReactNode }): JSX.Element {
  const [paused, setPausedState] = useState(false);
  const [feed, setFeed] = useState<RunFeedStatus>('connecting');
  const cursor = useRef({ id: '' });
  const { client } = useApi();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (paused) return;
    let pending: RefreshTargets | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = (targets?: RefreshTargets, refetchType: 'active' | 'none' = 'active'): void => {
      const predicate = (query: Query): boolean => affectedRunQuery(query, targets);
      if (refetchType === 'active') {
        // An initial read might predate the event. TanStack only cancels refetches by default.
        void queryClient.cancelQueries({
          type: 'active',
          fetchStatus: 'fetching',
          predicate: (query) => query.state.data === undefined && predicate(query),
        });
      }
      void queryClient.invalidateQueries({ predicate, refetchType });
    };
    const stop = followRunEvents(client, cursor.current, {
      onRun: (event) => {
        if (pending === undefined) {
          pending = { runs: new Set(), workflows: new Set() };
          // A replay can deliver many events at once. Read each affected query once per batch.
          timer = setTimeout(() => {
            refresh(pending);
            pending = undefined;
          }, REFRESH_BATCH_MS);
        }
        pending.runs.add(event.run_id);
        pending.workflows.add(event.workflow_id);
      },
      onRefresh: () => {
        clearTimeout(timer);
        pending = undefined;
        refresh();
      },
      onStatus: setFeed,
    });
    return () => {
      stop();
      clearTimeout(timer);
      if (pending !== undefined) refresh(pending, 'none');
    };
  }, [client, paused, queryClient]);

  const live = useMemo<Live>(
    () => ({
      paused,
      feed,
      setPaused: (next) => {
        setPausedState(next);
        if (!next) {
          setFeed('connecting');
          void queryClient.refetchQueries({
            type: 'active',
            predicate: (query) => query.meta?.['polled'] === true,
          });
        }
      },
    }),
    [feed, paused, queryClient],
  );
  return <LiveContext value={live}>{props.children}</LiveContext>;
}

/** The tab's live state, or null in a token tab. */
export function useLive(): Live | null {
  return use(LiveContext);
}
