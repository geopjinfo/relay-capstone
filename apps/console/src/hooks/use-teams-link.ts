import { useMutation, useQuery } from '@tanstack/react-query';
import type { TeamsLink, TeamsLinkPreview } from '@relay/contract';
import { useApi } from '../api/api-context.js';

// Kept out of query-keys.ts and endpoints.ts: only the lazy Teams link page imports this file.
const previewKey = (code: string) => ['teams', 'link', code] as const;

/**
 * Whose Teams account a link code is for, read without spending it (REQ-462 part three). Read
 * once: the code is single-use and short-lived, so a background refetch would only race the
 * confirm.
 */
export function useTeamsLinkPreview(code: string) {
  const { client } = useApi();
  return useQuery({
    queryKey: previewKey(code),
    queryFn: async ({ signal }) =>
      (
        await client.request<TeamsLinkPreview>('/teams/links/preview', {
          method: 'POST',
          body: { code },
          signal,
        })
      ).body,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/**
 * Spends the code, naming the account the preview showed, so the api refuses a code that would
 * link any other account (REQ-462 part three).
 */
export function useLinkTeams(code: string) {
  const { client } = useApi();
  return useMutation({
    mutationFn: async (shown: TeamsLinkPreview) =>
      (
        await client.request<TeamsLink>('/teams/links', {
          method: 'POST',
          body: { code, tenant_id: shown.tenant_id, aad_object_id: shown.aad_object_id },
        })
      ).body,
  });
}
