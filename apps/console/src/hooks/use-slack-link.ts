import { useMutation, useQuery } from '@tanstack/react-query';
import type { SlackLink, SlackLinkPreview } from '@relay/contract';
import { useApi } from '../api/api-context.js';

// Kept out of query-keys.ts and endpoints.ts: only the lazy Slack link page imports this file.
const previewKey = (code: string) => ['slack', 'link', code] as const;

/**
 * Whose Slack account a link code is for, read without spending it (REQ-461 part three). Read
 * once: the code is single-use and short-lived, so a background refetch would only race the
 * confirm.
 */
export function useSlackLinkPreview(code: string) {
  const { client } = useApi();
  return useQuery({
    queryKey: previewKey(code),
    queryFn: async ({ signal }) =>
      (
        await client.request<SlackLinkPreview>('/slack/links/preview', {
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
 * link any other account (REQ-461 part three).
 */
export function useLinkSlack(code: string) {
  const { client } = useApi();
  return useMutation({
    mutationFn: async (shown: SlackLinkPreview) =>
      (
        await client.request<SlackLink>('/slack/links', {
          method: 'POST',
          body: {
            code,
            slack_team_id: shown.slack_team_id,
            slack_user_id: shown.slack_user_id,
          },
        })
      ).body,
  });
}
