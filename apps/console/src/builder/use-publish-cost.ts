import { useQuery } from '@tanstack/react-query';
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
 * session, so other consoles make no call, and only while the dialog is open. Each opening reads
 * once (nothing is cached past a close), and an open dialog doesn't read again.
 */
export function usePublishCost(workflowId: string, open: boolean): PublishCost | undefined {
  const { client } = useApi();
  const enabled = useAiUsageNav(useSignedIn());
  const spend = useQuery({
    queryKey: queryKeys.aiSpend(`publish-cost:${workflowId}`),
    queryFn: ({ signal }) =>
      getAiSpendBreakdown(
        client,
        new URLSearchParams({
          from: new Date(Date.now() - LOOKBACK_MS).toISOString(),
          workflowId,
        }),
        signal,
      ),
    enabled: enabled && open,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (!enabled) return undefined;
  if (spend.data !== undefined) {
    const price = callPriceFromSpend(spend.data, workflowId);
    return price === null ? { kind: 'none' } : { kind: 'priced', price };
  }
  return spend.isError ? { kind: 'failed' } : { kind: 'loading' };
}
