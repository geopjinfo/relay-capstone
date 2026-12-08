import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import type { Workflow, WorkflowDefinition } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { createWorkflow } from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';

function blankDefinition(): WorkflowDefinition {
  return {
    id: `wf_${crypto.randomUUID().replaceAll('-', '')}`,
    name: 'Untitled workflow',
    trigger: { type: 'manual' },
    entry: '',
    // The same cap the setup wizard's blank start gets, so both start points match.
    limits: { max_steps: 10 },
    nodes: [],
  };
}

/** Stores an empty draft workflow and opens its builder (REQ-519). Nothing here publishes. */
export function useStartBlank(): UseMutationResult<Workflow, unknown, void> {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const router = useRouter();
  return useMutation({
    mutationFn: () => createWorkflow(client, blankDefinition()),
    onSuccess: (workflow) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workflows() });
      void router.navigate({
        to: '/workflows/$workflowId/builder',
        params: { workflowId: workflow.id },
      });
    },
  });
}
