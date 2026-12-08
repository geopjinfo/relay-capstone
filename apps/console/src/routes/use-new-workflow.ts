import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useCallback, useRef } from 'react';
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

export interface StartBlank {
  readonly start: () => void;
  readonly pending: boolean;
  readonly error: unknown;
}

/** Stores an empty draft workflow and opens its builder (REQ-519). Nothing here publishes. */
export function useStartBlank(): StartBlank {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const router = useRouter();
  // A ref, not isPending: two clicks in one render would both see isPending false.
  const inFlight = useRef(false);
  const create = useMutation({
    mutationFn: () => createWorkflow(client, blankDefinition()),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workflows() });
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });
  const { mutate } = create;
  const start = useCallback(() => {
    if (inFlight.current) return;
    inFlight.current = true;
    // mutate's own onSuccess is dropped once the page unmounts, so a person who has left
    // isn't pulled into the builder when the create lands.
    mutate(undefined, {
      onSuccess: (workflow: Workflow) => {
        void router.navigate({
          to: '/workflows/$workflowId/builder',
          params: { workflowId: workflow.id },
        });
      },
    });
  }, [mutate, router]);
  return { start, pending: create.isPending, error: create.isError ? create.error : null };
}
