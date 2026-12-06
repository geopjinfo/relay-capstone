import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { AiSpend, Run } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getAiSpend } from '../api/ai-spend.js';
import { runSpendParams } from '../app/ai-usage.js';
import { queryKeys } from './query-keys.js';

/**
 * A run's booked AI spend (REQ-418 part two). Keyed by its token count, so the polled run reads
 * it again only when a model call has landed; a failure is left to the caller as a hint.
 */
export function useRunAiCost(
  run: Pick<Run, 'run_id' | 'created_at' | 'ai_tokens_used'>,
  enabled: boolean,
): UseQueryResult<AiSpend> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiSpend(`run:${run.run_id}:${String(run.ai_tokens_used)}`),
    queryFn: ({ signal }) => getAiSpend(client, runSpendParams(run, Date.now()), signal),
    enabled: enabled && run.ai_tokens_used > 0,
    retry: false,
    refetchOnWindowFocus: false,
    placeholderData: (previous) => previous,
  });
}
