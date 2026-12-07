import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import type { Workflow, WorkflowDefinition } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { updateWorkflow } from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';

/** Saves the builder's edit as the workflow's draft and puts the stored workflow in the cache. */
export function useSaveDraft(
  workflowId: string,
): UseMutationResult<Workflow, unknown, WorkflowDefinition> {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (definition: WorkflowDefinition) => updateWorkflow(client, workflowId, definition),
    onSuccess: (workflow) => {
      queryClient.setQueryData(queryKeys.workflow(workflowId), workflow);
    },
  });
}
