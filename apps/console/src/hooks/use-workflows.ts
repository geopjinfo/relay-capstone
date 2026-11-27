import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { Workflow, WorkflowList } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getWorkflow, listWorkflows } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

export function useWorkflows(): UseQueryResult<WorkflowList> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.workflows(),
    queryFn: ({ signal }) => listWorkflows(client, signal),
  });
}

export function useWorkflow(workflowId: string): UseQueryResult<Workflow> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.workflow(workflowId),
    queryFn: ({ signal }) => getWorkflow(client, workflowId, signal),
  });
}
