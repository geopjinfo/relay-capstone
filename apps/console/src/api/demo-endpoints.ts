import type {
  DecisionResponse,
  DemoRunList,
  DemoVisitor,
  DemoWorkflowList,
  RecoveryChild,
  RecoveryPreview,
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

/** The recovery plan for one of the visitor's runs (REQ-585), the platform's preview shape. */
export async function getDemoRecovery(
  client: ApiClient,
  runId: string,
  signal?: AbortSignal,
): Promise<RecoveryPreview> {
  return (
    await client.request<RecoveryPreview>(
      `/demo/runs/${encodeURIComponent(runId)}/recover`,
      signal === undefined ? {} : { signal },
    )
  ).body;
}

/** Recovers one of the visitor's failed runs; answers the new child, or the one already made. */
export async function recoverDemoRun(client: ApiClient, runId: string): Promise<RecoveryChild> {
  return (
    await client.request<RecoveryChild>(`/demo/runs/${encodeURIComponent(runId)}/recover`, {
      method: 'POST',
      body: { confirm: true },
    })
  ).body;
}

/** The chaos demo's counters (REQ-490), from the mock world's ledger. */
export interface ChaosStats {
  readonly kills: number;
  readonly executed: number;
  readonly replayed: number;
  readonly duplicates: number;
  readonly workers?: { readonly id: string; readonly runs: number }[];
  readonly last_kill?: {
    readonly run_id: string;
    readonly worker: string;
    readonly at: string;
    readonly taken_over_by: string | null;
  } | null;
  /** When the demo's email outage ends, or null while email is up; absent without the switch. */
  readonly email_down_until?: string | null;
  /** True while the demo waits for a quiet moment to reset its refunded sample orders. */
  readonly orders_resetting?: boolean;
  /** False on a deployment with no kill switch (D-1714); absent where there is one. */
  readonly kill_available?: false;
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

/** Takes the demo's email provider down for everyone for 45 s (REQ-585). */
export async function startEmailOutage(client: ApiClient): Promise<{ email_down_until: string }> {
  return (
    await client.request<{ email_down_until: string }>('/chaos/demo/email-outage', {
      method: 'POST',
    })
  ).body;
}
