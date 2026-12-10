import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { AiSpend, Run } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { fromThisWorkspace } from '../app/query-client.js';
import { getAiSpend } from '../api/ai-spend.js';
import { runSpendParams } from '../app/ai-usage.js';
import { queryKeys } from './query-keys.js';

/**
 * A run's booked AI spend (REQ-418 part two). Keyed by its token count, so the polled run reads
 * it again only when a model call has landed, and by whether it has ended: the api's clock ends
 * the window and can trail the database's, so one read after the end catches a last call the
 * read beside it missed. A failure is left to the caller as a hint.
 */
export function useRunAiCost(
  run: Pick<Run, 'run_id' | 'created_at' | 'ai_tokens_used' | 'finished_at'>,
  enabled: boolean,
): UseQueryResult<AiSpend> {
  const { client } = useApi();
  const cache = useQueryClient();
  return useQuery({
    queryKey: queryKeys.aiSpend(
      `run:${run.run_id}:${String(run.ai_tokens_used)}:${run.finished_at === null ? 'open' : 'ended'}`,
    ),
    queryFn: ({ signal }) => getAiSpend(client, runSpendParams(run, Date.now()), signal),
    enabled: enabled && run.ai_tokens_used > 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: (previous, query) => (fromThisWorkspace(cache, query) ? previous : undefined),
  });
}
