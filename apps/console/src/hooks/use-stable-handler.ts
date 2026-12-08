import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * A function that stays the same across renders and calls the latest `handler`, for event
 * handlers passed to memoised rows or through context: a new function on every render would
 * redraw all of them on every key press (D-1902). Call it from events only, never during render.
 */
export function useStableHandler<A extends unknown[]>(
  handler: (...args: A) => void,
): (...args: A) => void {
  const latest = useRef(handler);
  useLayoutEffect(() => {
    latest.current = handler;
  });
  return useCallback((...args: A) => {
    latest.current(...args);
  }, []);
}
