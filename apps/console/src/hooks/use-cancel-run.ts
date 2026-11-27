import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { cancelRun } from '../api/endpoints.js';
import { isConflict } from './use-approvals.js';
import { queryKeys } from './query-keys.js';

export type CancelOutcome =
  | { kind: 'cancelled' }
  | { kind: 'requested' }
  | { kind: 'already_finished' }
  | { kind: 'failed'; error: unknown };

/** Sent once (mutations never retry); every outcome refreshes runs and approvals (REQ-035, REQ-036). */
export function useCancelRun(runId: string, onOutcome: (o: CancelOutcome) => void) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => cancelRun(client, runId),
    onSuccess: (res) => {
      onOutcome(res.status === 202 ? { kind: 'requested' } : { kind: 'cancelled' });
    },
    onError: (error) => {
      onOutcome(isConflict(error) ? { kind: 'already_finished' } : { kind: 'failed', error });
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.runs() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.approvals() }),
      ]);
    },
  });
}
