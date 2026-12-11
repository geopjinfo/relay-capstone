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
import { followSharedRunEvents, type RunFeedStatus } from '../api/run-events.js';
import type { RunEventTarget } from '@relay/contract/event-stream';
import { ATTENTION_RUN_STATUSES, queryKeys } from '../hooks/query-keys.js';
import { useActiveWorkspace } from '../hooks/use-org-settings.js';

/** The signed-in tab’s live updates can be paused (WCAG 2.2.2). */
export interface Live {
  paused: boolean;
  feed: RunFeedStatus;
  safetyPollStartedAt: number;
  setPaused: (paused: boolean) => void;
}

const LiveContext = createContext<Live | null>(null);

/** Polling hooks mark their queries so a resume refetches those and nothing else. */
export const POLLED = { polled: true } as const;

const REFRESH_BATCH_MS = 250;

function matchesStatus(statuses: readonly unknown[], target: RunEventTarget): boolean {
  return statuses.includes(target.from_status) || statuses.includes(target.to_status);
}

function affectedRunQuery(query: Query, target: RunEventTarget | undefined): boolean {
  const [root, kind, scope, statuses, idPrefix] = query.queryKey;
  if (root !== queryKeys.runs()[0]) return false;
  switch (kind) {
    case 'detail':
      return target === undefined || scope === target.run_id;
    case 'list':
      return (
        target === undefined ||
        ((scope === null || scope === target.workflow_id) &&
          (!Array.isArray(statuses) || statuses.length === 0 || matchesStatus(statuses, target)) &&
          (typeof idPrefix !== 'string' || target.run_id.startsWith(idPrefix)))
      );
    case 'overview':
      return (
        target === undefined || scope === 'recent' || matchesStatus(ATTENTION_RUN_STATUSES, target)
      );
    default:
      return false;
  }
}

/**
 * Mounted only for a signed-in session, so a token tab has no `Live` and polls exactly like v1.
 * Resuming refetches the polled queries on screen at once rather than at the next tick; frozen
 * "Load more" pages are not polled, so they are left alone.
 */
export function LiveProvider(props: {
  children: ReactNode;
  session: string | undefined;
  onSessionEnded: () => void;
}): JSX.Element {
  const [paused, setPausedState] = useState(false);
  const [feed, setFeed] = useState<RunFeedStatus>('connecting');
  const [safetyPollStartedAt] = useState(() => Date.now());
  const cursor = useRef({ id: '' });
  const wasPaused = useRef(false);
  const { client } = useApi();
  const queryClient = useQueryClient();
  const { session, onSessionEnded } = props;
  // A switch reconnects: the old stream carried the old workspace's runs (REQ-731).
  const workspace = useActiveWorkspace();
  const cursorWorkspace = useRef(workspace);

  useEffect(() => {
    if (paused) {
      wasPaused.current = true;
      return;
    }
    const pending = new Set<Query>();
    const waiting = new Set<Query>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const cache = queryClient.getQueryCache();

    function flush(): void {
      timer = undefined;
      const ready = new Set<Query>();
      for (const query of pending) {
        if (!query.isActive() || query.state.fetchStatus !== 'fetching') {
          ready.add(query);
          continue;
        }
        // Join the current read so resuming and incoming events share one follow-up.
        waiting.add(query);
        const predicate = (candidate: Query): boolean => candidate === query;
        void queryClient
          .refetchQueries({ predicate, type: 'active' }, { cancelRefetch: false })
          .then(() => {
            waiting.delete(query);
            if (!stopped)
              void queryClient.invalidateQueries({ predicate }, { cancelRefetch: false });
          });
      }
      pending.clear();
      if (ready.size > 0) {
        const predicate = (query: Query): boolean => ready.has(query);
        if (document.visibilityState === 'hidden') {
          void queryClient.invalidateQueries({ predicate, refetchType: 'none' });
        } else {
          void queryClient.invalidateQueries({ predicate }, { cancelRefetch: false });
        }
      }
    }

    function reconcileVisible(): void {
      if (document.visibilityState !== 'visible') return;
      for (const query of cache.findAll({
        type: 'active',
        predicate: (query) => query.meta?.['polled'] === true && query.isStale(),
      })) {
        pending.add(query);
      }
      flush();
    }

    function schedule(target?: RunEventTarget): void {
      for (const query of cache.findAll({
        predicate: (query) => affectedRunQuery(query, target),
      })) {
        if (!waiting.has(query)) pending.add(query);
      }
      if (pending.size > 0) timer ??= setTimeout(flush, REFRESH_BATCH_MS);
    }

    if (wasPaused.current) {
      wasPaused.current = false;
      for (const query of cache.findAll({
        type: 'active',
        predicate: (query) => query.meta?.['polled'] === true,
      })) {
        pending.add(query);
      }
      flush();
    }

    document.addEventListener('visibilitychange', reconcileVisible);

    if (cursorWorkspace.current !== workspace) {
      // Event ids belong to one workspace's stream, so the new one starts from now.
      cursorWorkspace.current = workspace;
      cursor.current.id = '';
    }
    const stop = followSharedRunEvents(client, cursor.current, {
      session,
      onSessionEnded,
      onRun: schedule,
      onRefresh: schedule,
      onStatus: setFeed,
      workspace,
    });
    return () => {
      stopped = true;
      stop();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', reconcileVisible);
      if (pending.size > 0 || waiting.size > 0) {
        void queryClient.invalidateQueries({
          predicate: (query) => pending.has(query) || waiting.has(query),
          refetchType: 'none',
        });
      }
    };
  }, [client, paused, queryClient, session, onSessionEnded, workspace]);

  const live = useMemo<Live>(
    () => ({
      paused,
      feed,
      safetyPollStartedAt,
      setPaused: (next) => {
        setPausedState(next);
        if (!next) setFeed('connecting');
      },
    }),
    [feed, paused, safetyPollStartedAt],
  );
  return <LiveContext value={live}>{props.children}</LiveContext>;
}

/** The tab's live state, or null in a token tab. */
export function useLive(): Live | null {
  return use(LiveContext);
}
