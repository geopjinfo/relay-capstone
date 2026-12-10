import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useApi } from '../api/api-context.js';
import { probeOperator } from '../api/operator-probe.js';
import { multiTenancyEnabled, useCachedBootFlags } from './use-profile.js';
import { queryKeys } from './query-keys.js';

/**
 * Whether the shell shows the Operator link (REQ-780, D-2237). Only a signed-in session on a
 * multi-mode install asks, once per session; single mode and token tabs never call the route.
 * The answer is fetched into the cache and read from it with no observer, like the shell's other
 * nav flags, so a cleared cache (sign-out, a refused token) stays empty. With no observer it
 * would be garbage-collected after five minutes and asked again, so it is never collected, and
 * workspace resets leave operator keys alone. Kept apart from the operator pages' hooks so their
 * code stays in the pages' lazy chunk.
 */
export function useOperatorNav(signedIn: boolean): boolean {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const boot = useCachedBootFlags();
  const want = signedIn && multiTenancyEnabled(boot);
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  );
  const known = useSyncExternalStore(subscribe, () =>
    queryClient.getQueryData<boolean>(queryKeys.isOperator()),
  );
  useEffect(() => {
    if (!want || known !== undefined) return;
    queryClient
      .query({
        queryKey: queryKeys.isOperator(),
        queryFn: ({ signal }) => probeOperator(client, signal),
        staleTime: Infinity,
        gcTime: Infinity,
        retry: false,
      })
      .catch(() => undefined);
  }, [want, known, queryClient, client]);
  return want && known === true;
}
