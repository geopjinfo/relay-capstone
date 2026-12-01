import { useQueryClient } from '@tanstack/react-query';
import { createContext, use, useMemo, useState, type JSX, type ReactNode } from 'react';

/** Whether a signed-in tab polls (REQ-253a). The reader can pause it (WCAG 2.2.2). */
export interface Live {
  paused: boolean;
  setPaused: (paused: boolean) => void;
}

const LiveContext = createContext<Live | null>(null);

/** Polling hooks mark their queries so a resume refetches those and nothing else. */
export const POLLED = { polled: true } as const;

/**
 * Mounted only for a signed-in session, so a token tab has no `Live` and polls exactly like v1.
 * Resuming refetches the polled queries on screen at once rather than at the next tick; frozen
 * "Load more" pages are not polled, so they are left alone.
 */
export function LiveProvider(props: { children: ReactNode }): JSX.Element {
  const [paused, setPausedState] = useState(false);
  const queryClient = useQueryClient();
  const live = useMemo<Live>(
    () => ({
      paused,
      setPaused: (next) => {
        setPausedState(next);
        if (!next) {
          void queryClient.refetchQueries({
            type: 'active',
            predicate: (query) => query.meta?.['polled'] === true,
          });
        }
      },
    }),
    [paused, queryClient],
  );
  return <LiveContext value={live}>{props.children}</LiveContext>;
}

/** The tab's live state, or null in a token tab. */
export function useLive(): Live | null {
  return use(LiveContext);
}
