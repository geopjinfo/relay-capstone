import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';

/**
 * Leaving during issuance can activate a credential the user never gets to copy. `busy` replaces
 * the mutation check for a page that holds a credential in its own state; pass a stable function.
 */
export function useCredentialNavigationGuard(
  mutation: { mutationKey: readonly string[] },
  confirmLeaving: (cache: QueryClient) => boolean,
  busy?: () => boolean,
): void {
  const cache = useQueryClient();
  const { history } = useRouter();
  useEffect(() => {
    const active = (): boolean => (busy === undefined ? cache.isMutating(mutation) > 0 : busy());
    const unblock = history.block({
      blockerFn: ({ currentLocation, nextLocation }) =>
        currentLocation.href !== nextLocation.href && !confirmLeaving(cache),
      enableBeforeUnload: active,
    });
    function followHashLink(event: MouseEvent): void {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        !active()
      )
        return;
      const link = event.target instanceof Element ? event.target.closest('a[href^="#/"]') : null;
      if (!(link instanceof HTMLAnchorElement) || (link.target !== '' && link.target !== '_self'))
        return;
      // Bare hash links change the address before the router can block them.
      event.preventDefault();
      history.push(link.hash.slice(1));
    }
    document.addEventListener('click', followHashLink);
    return () => {
      unblock();
      document.removeEventListener('click', followHashLink);
    };
  }, [cache, history, mutation, confirmLeaving, busy]);
}
