import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useApi } from '../api/api-context.js';
import { compileWorkflow } from '../api/endpoints.js';
import { handOff, stepsOf } from '../builder/drafted-steps.js';
import { queryKeys } from '../hooks/query-keys.js';

export type StartOutcome =
  | { readonly kind: 'drafted'; readonly workflowId: string }
  | {
      readonly kind: 'refused';
      readonly reason: string;
      readonly missing: readonly string[];
      readonly recorded: string | null;
    }
  | { readonly kind: 'failed'; readonly error: unknown };

/**
 * Compiles a description into a new, unpublished workflow (REQ-328) and hands the compiler's
 * words to the builder that opens next. Nothing here publishes.
 */
export function useStartFromDescription(): (description: string) => Promise<StartOutcome> {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useCallback(
    async (description) => {
      try {
        const res = await compileWorkflow(client, description);
        if ('refusal' in res) {
          return {
            kind: 'refused',
            reason: res.refusal.reason,
            missing: res.refusal.missing_capabilities,
            recorded: res.recorded ?? null,
          };
        }
        handOff(res.draft.id, {
          explanation: res.explanation,
          warnings: res.warnings,
          questions: res.questions ?? [],
          recorded: res.recorded ?? null,
          steps: stepsOf(res.draft.definition['nodes']),
        });
        void queryClient.invalidateQueries({ queryKey: queryKeys.workflows() });
        return { kind: 'drafted', workflowId: res.draft.id };
      } catch (error) {
        return { kind: 'failed', error };
      }
    },
    [client, queryClient],
  );
}
