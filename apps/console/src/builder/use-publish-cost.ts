import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { getAiSpendBreakdown } from '../api/ai-spend.js';
import { useSignedIn } from '../app/use-signed-in.js';
import { useAiUsageNav } from '../hooks/use-profile.js';
import { queryKeys } from '../hooks/query-keys.js';
import { callPriceFromSpend } from './publish-estimate.js';
import type { PublishCost } from './publish-estimate-panel.js';

const LOOKBACK_MS = 30 * 86_400_000;

/**
 * The publish dialog's AI cost basis (REQ-373 part two): this workflow's booked calls over the
 * 30 days before the read, split by step. Only where the api books spend for a signed-in
 * session, so other consoles make no call, and only while the dialog is open on a definition with
 * an AI step. The dialog stays mounted while closed, so its last answer stays in the observer:
 * each opening reads again, and an earlier opening's answer is never shown while that read is
 * pending, paused offline or after it failed, and closing the dialog cancels a read still out.
 * An open dialog doesn't read again.
 */
export function usePublishCost(
  workflowId: string,
  open: boolean,
  hasAiStep: boolean,
): PublishCost | undefined {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const enabled = useAiUsageNav(useSignedIn());
  useEffect(() => {
    if (!open) return;
    // A read still out when the dialog closes would answer the next opening, so drop it.
    return () => {
      void queryClient.cancelQueries({ queryKey: queryKeys.publishCost(workflowId) });
    };
  }, [open, queryClient, workflowId]);
  const spend = useQuery({
    queryKey: queryKeys.publishCost(workflowId),
    queryFn: ({ signal }) =>
      getAiSpendBreakdown(
        client,
        new URLSearchParams({
          from: new Date(Date.now() - LOOKBACK_MS).toISOString(),
          workflowId,
        }),
        signal,
      ),
    enabled: enabled && open && hasAiStep,
    // Each opening is a new read: the answer is stale as soon as it lands.
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (!enabled) return undefined;
  // Offline, TanStack pauses the read rather than fetching it; it is still this opening's read.
  if (spend.fetchStatus !== 'idle') return { kind: 'loading' };
  if (spend.isError) return { kind: 'failed' };
  if (spend.data !== undefined) {
    const price = callPriceFromSpend(spend.data, workflowId);
    return price === null ? { kind: 'none' } : { kind: 'priced', price };
  }
  return { kind: 'loading' };
}
