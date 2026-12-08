import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { WorkflowDefinition } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import { useApi } from '../api/api-context.js';
import { createWorkflow, getWorkflow, publishWorkflow, updateWorkflow } from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';
import type { HandlerRead } from './undo-model.js';

/** The source's undo handler (REQ-583), read only when undos can be offered at all. */
export function useUndoHandler(handlerId: string | null): HandlerRead {
  const { client } = useApi();
  const query = useQuery({
    queryKey: queryKeys.undoHandler(handlerId ?? ''),
    enabled: handlerId !== null,
    queryFn: async ({ signal }) => {
      try {
        return (await getWorkflow(client, handlerId ?? '', signal)).definition;
      } catch (err) {
        // No workflow has the id yet: the first save creates it.
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    retry: false,
  });
  if (query.isError) return { kind: 'failed' };
  return query.data === undefined ? { kind: 'loading' } : { kind: 'loaded', workflow: query.data };
}

/**
 * Saves and publishes the handler. The source names it in on_failure, so it must exist and be
 * published before failures route to it.
 */
export function useSendUndoHandler(): (
  handlerId: string,
  save: { readonly create: boolean; readonly handler: WorkflowDefinition },
) => Promise<void> {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return async (handlerId, { create, handler }) => {
    if (create) await createWorkflow(client, handler);
    else await updateWorkflow(client, handlerId, handler);
    await publishWorkflow(client, handlerId);
    await queryClient.invalidateQueries({ queryKey: queryKeys.undoHandler(handlerId) });
  };
}
