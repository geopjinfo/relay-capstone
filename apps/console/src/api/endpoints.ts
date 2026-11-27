import type { Workflow, WorkflowList } from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

// One function per route, so paths are spelled once and pages never build URLs (REQ-042).
const seg = encodeURIComponent;

export async function listWorkflows(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<WorkflowList> {
  return (await client.request<WorkflowList>('/workflows', signal ? { signal } : {})).body;
}

export async function getWorkflow(
  client: ApiClient,
  workflowId: string,
  signal?: AbortSignal,
): Promise<Workflow> {
  return (await client.request<Workflow>(`/workflows/${seg(workflowId)}`, signal ? { signal } : {}))
    .body;
}
