import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import { useApi } from '../api/api-context.js';
import { createWorkflow, getWorkflow, publishWorkflow, updateWorkflow } from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';
import type { HandlerRead, StoredHandler } from './undo-model.js';

/** The source's undo handler (REQ-583), read only when undos can be offered at all. */
export function useUndoHandler(handlerId: string | null): HandlerRead {
  const { client } = useApi();
  const query = useQuery({
    queryKey: queryKeys.undoHandler(handlerId ?? ''),
    enabled: handlerId !== null,
    queryFn: async ({ signal }): Promise<StoredHandler | null> => {
      try {
        const workflow = await getWorkflow(client, handlerId ?? '', signal);
        return { definition: workflow.definition, published: workflow.status === 'published' };
      } catch (err) {
        // No workflow has the id yet: the first save creates it.
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    retry: false,
  });
  const { isError, data } = query;
  // One object per answer, so what the editor derives from it isn't redone every render.
  return useMemo(
    () =>
      // A refresh that fails after a write keeps the last answer rather than hiding the undos.
      data !== undefined
        ? { kind: 'loaded', workflow: data }
        : isError
          ? { kind: 'failed' }
          : { kind: 'loading' },
    [isError, data],
  );
}

/** The handler's two writes, each refreshing the read so the editor sees what was stored. */
export function useUndoHandlerWrites(): {
  save: (handlerId: string, handler: WorkflowDefinition, create: boolean) => Promise<void>;
  publish: (handlerId: string) => Promise<void>;
} {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const refresh = (handlerId: string): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: queryKeys.undoHandler(handlerId) });
  return {
    save: async (handlerId, handler, create) => {
      if (create) await createWorkflow(client, handler);
      else await updateWorkflow(client, handlerId, handler);
      await refresh(handlerId);
    },
    publish: async (handlerId) => {
      await publishWorkflow(client, handlerId);
      await refresh(handlerId);
    },
  };
}
