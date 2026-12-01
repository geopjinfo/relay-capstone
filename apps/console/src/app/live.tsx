import { useQueryClient } from '@tanstack/react-query';
import { createContext, use, useState, type JSX, type ReactNode } from 'react';

/** Whether a signed-in tab polls (REQ-253a). The reader can pause it (WCAG 2.2.2). */
export interface Live {
  paused: boolean;
  setPaused: (paused: boolean) => void;
}

const LiveContext = createContext<Live | null>(null);

/**
 * Mounted only for a signed-in session, so a token tab has no `Live` and polls exactly like v1.
 * Resuming refetches what is on screen at once rather than at the next tick.
 */
export function LiveProvider(props: { children: ReactNode }): JSX.Element {
  const [paused, setPausedState] = useState(false);
  const queryClient = useQueryClient();
  const setPaused = (next: boolean): void => {
    setPausedState(next);
    if (!next) void queryClient.refetchQueries({ type: 'active' });
  };
  return <LiveContext value={{ paused, setPaused }}>{props.children}</LiveContext>;
}

/** The tab's live state, or null in a token tab. */
export function useLive(): Live | null {
  return use(LiveContext);
}
