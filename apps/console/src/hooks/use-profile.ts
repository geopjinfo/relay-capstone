import { useQuery, type UseQueryResult } from '@tanstack/react-query';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- The feature-flags entry point uses Zod Mini under the console CSP.
import { FlagsResponse } from '@relay/contract/feature-flags';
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
  return useBootFlags()?.profile ?? null;
}

export function useBootFlags(): FlagsResponse | undefined {
  return useBootFlagsQuery().data;
}

/** The same read, for a page that must tell "not read yet" from "couldn't read". */
export function useBootFlagsQuery(): UseQueryResult<FlagsResponse> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.flags(),
    queryFn: async ({ signal }) => FlagsResponse.parse((await getFlags(client, signal)).body),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}
