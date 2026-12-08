import type {
  DecisionResponse,
  DemoRunList,
  DemoVisitor,
  DemoWorkflowList,
  Run,
  TriggerResponse,
} from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

// The hosted trial's open api (REQ-486). The client sends the visitor token, never the platform's.

export async function addDemoVisitor(client: ApiClient): Promise<DemoVisitor> {
  return (await client.request<DemoVisitor>('/demo/visitors', { method: 'POST' })).body;
}

export async function listDemoWorkflows(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<DemoWorkflowList> {
  return (
    await client.request<DemoWorkflowList>(
      '/demo/workflows',
      signal === undefined ? {} : { signal },
    )
  ).body;
}

export async function startDemoRun(
  client: ApiClient,
  workflowId: string,
  input: Record<string, unknown>,
): Promise<TriggerResponse> {
  return (
    await client.request<TriggerResponse>('/demo/runs', {
      method: 'POST',
      body: { workflow_id: workflowId, input },
    })
  ).body;
}

export async function listDemoRuns(client: ApiClient, signal?: AbortSignal): Promise<DemoRunList> {
  return (await client.request<DemoRunList>('/demo/runs', signal === undefined ? {} : { signal }))
    .body;
}

export async function getDemoRun(
  client: ApiClient,
  runId: string,
  signal?: AbortSignal,
): Promise<Run> {
  return (
    await client.request<Run>(
      `/demo/runs/${encodeURIComponent(runId)}`,
      signal === undefined ? {} : { signal },
    )
  ).body;
}

export async function decideDemoRun(
  client: ApiClient,
  runId: string,
  decision: 'approve' | 'reject',
): Promise<DecisionResponse> {
  return (
    await client.request<DecisionResponse>(`/demo/runs/${encodeURIComponent(runId)}/${decision}`, {
      method: 'POST',
    })
  ).body;
}

/** The chaos demo's counters (REQ-490), from the mock world's ledger. */
export interface ChaosStats {
  readonly kills: number;
  readonly executed: number;
  readonly replayed: number;
  readonly duplicates: number;
}

// The chaos demo's routes sit behind the demo edge on the same origin; a server without the
// chaos demo answers 404 and the page leaves the panel out.
export async function getChaosStats(client: ApiClient, signal?: AbortSignal): Promise<ChaosStats> {
  return (
    await client.request<ChaosStats>('/chaos/demo/stats', signal === undefined ? {} : { signal })
  ).body;
}

export async function killDemoWorker(client: ApiClient, runId: string): Promise<void> {
  await client.request<unknown>(`/chaos/demo/runs/${encodeURIComponent(runId)}/kill-worker`, {
    method: 'POST',
  });
}
