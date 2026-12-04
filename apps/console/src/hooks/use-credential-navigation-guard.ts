import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';

/** Leaving during issuance can activate a credential the user never gets to copy. */
export function useCredentialNavigationGuard(
  mutation: { mutationKey: readonly string[] },
  confirmLeaving: (cache: QueryClient) => boolean,
): void {
  const cache = useQueryClient();
  const { history } = useRouter();
  useEffect(() => {
    const unblock = history.block({
      blockerFn: ({ currentLocation, nextLocation }) =>
        currentLocation.href !== nextLocation.href && !confirmLeaving(cache),
      enableBeforeUnload: () => cache.isMutating(mutation) > 0,
    });
    function followHashLink(event: MouseEvent): void {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        cache.isMutating(mutation) === 0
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
  }, [cache, history, mutation, confirmLeaving]);
}
