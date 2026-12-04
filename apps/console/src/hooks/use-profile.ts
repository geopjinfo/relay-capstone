import { useQuery } from '@tanstack/react-query';
import type { RelayProfile } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getFlags } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

/**
 * The api's profile for the shell's environment badge (REQ-241), or null while unknown or on
 * any error. Asked once per session and never retried: the badge is a hint, and a failure here
 * must not reach a banner. Only a signed-in session mounts it, so token tabs keep v1's calls.
 */
export function useProfile(): RelayProfile | null {
  const { client } = useApi();
  const settings = useQuery({
    queryKey: queryKeys.flags(),
    queryFn: ({ signal }) => getFlags(client, signal),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  return settings.data?.body.profile ?? null;
}
