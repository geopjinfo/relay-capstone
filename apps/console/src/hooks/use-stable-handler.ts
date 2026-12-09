import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * A function that stays the same across renders and calls the latest `handler`, for event
 * handlers passed to memoised rows or through context: a new function on every render would
 * redraw all of them on every key press (D-1902). Call it from events only: not during render,
 * and not from a child's layout effect, which runs before this one and would get the last handler.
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
