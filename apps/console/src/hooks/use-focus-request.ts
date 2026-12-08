import { useEffect, useRef, useState, type RefObject } from 'react';

/**
 * Moves focus to an element after the render that follows a request's answer (REQ-041). Asking
 * from a mutation callback and focusing in an effect means the target is rendered and enabled
 * (a button disabled in flight is enabled again) before focus goes to it.
 */
export function useFocusRequest(ready: boolean): (target: RefObject<HTMLElement | null>) => void {
  const [request, setRequest] = useState<{ target: RefObject<HTMLElement | null> } | null>(null);
  // One request, one move: a later answer of the same mutation must not pull focus back to it.
  const done = useRef<typeof request>(null);
  useEffect(() => {
    if (request === null || !ready || done.current === request) return;
    done.current = request;
    request.target.current?.focus();
  }, [request, ready]);
  return (target) => {
    setRequest({ target });
  };
}
