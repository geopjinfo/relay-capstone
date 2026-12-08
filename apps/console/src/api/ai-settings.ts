import type { AiBudgetChange, AiBudgetKeyQuery, AiBudgets, AiBudgetUpdate } from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

/**
 * A provider connection as `GET /ai/connections` answers it (REQ-411). The api checks it against
 * the schema in packages/clients; the console takes nothing from that package, so it is restated.
 */
/**
 * Where a connection's provider keeps data, as the gateway operator vouches for it (REQ-420).
 * A null region and collection with no retention means the operator no longer allows it.
 */
export interface DataControls {
  region: 'eu' | 'us' | 'global' | null;
  zeroRetention: boolean;
  dataCollection: 'deny' | null;
}

export interface ProviderConnection {
  id: string;
  provider: string;
  baseUrl: string;
  models: string[];
  enabled: boolean;
  keyLastFour: string;
  keyFingerprint: string;
  /** Absent from a gateway older than REQ-420. */
  dataControls?: DataControls;
}

export interface ProviderConnectionInput {
  provider: string;
  baseUrl: string;
  models: string[];
  apiKey: string;
}

// Only Admin calls these, and Admin is a signed-in session's page, so no bearer token goes along.
const SESSION = { cookieOnly: true } as const;

export async function listProviderConnections(
  client: ApiClient,
  signal: AbortSignal,
): Promise<ProviderConnection[]> {
  return (await client.request<ProviderConnection[]>('/ai/connections', { ...SESSION, signal }))
    .body;
}

export async function registerProviderConnection(
  client: ApiClient,
  body: ProviderConnectionInput,
): Promise<ProviderConnection> {
  return (
    await client.request<ProviderConnection>('/ai/connections', {
      ...SESSION,
      method: 'POST',
      body,
    })
  ).body;
}

export async function testProviderConnection(
  client: ApiClient,
  id: string,
): Promise<{ ok: boolean }> {
  return (
    await client.request<{ ok: boolean }>(`/ai/connections/${encodeURIComponent(id)}/test`, {
      ...SESSION,
      method: 'POST',
    })
  ).body;
}

export async function setProviderConnectionEnabled(
  client: ApiClient,
  id: string,
  enabled: boolean,
): Promise<ProviderConnection> {
  return (
    await client.request<ProviderConnection>(`/ai/connections/${encodeURIComponent(id)}/enabled`, {
      ...SESSION,
      method: 'PUT',
      body: { enabled },
    })
  ).body;
}

export async function getAiBudgets(client: ApiClient, signal: AbortSignal): Promise<AiBudgets> {
  return (await client.request<AiBudgets>('/ai/budgets', { ...SESSION, signal })).body;
}

export async function putAiBudget(
  client: ApiClient,
  body: AiBudgetUpdate,
): Promise<AiBudgetChange> {
  return (await client.request<AiBudgetChange>('/ai/budgets', { ...SESSION, method: 'PUT', body }))
    .body;
}

export async function deleteAiBudget(
  client: ApiClient,
  key: AiBudgetKeyQuery,
): Promise<AiBudgetChange> {
  const query = new URLSearchParams({ scope: key.scope });
  if (key.workflowId !== undefined) query.set('workflowId', key.workflowId);
  return (
    await client.request<AiBudgetChange>(`/ai/budgets?${query.toString()}`, {
      ...SESSION,
      method: 'DELETE',
    })
  ).body;
}

/**
 * Routes over provider connections (REQ-415), restated from packages/clients like the
 * connection above.
 */
export interface RouteStep {
  connectionId: string;
  model: string;
  timeoutMs: number;
  /** When this step fails, try the next one; off means the call fails here. */
  fallback: boolean;
}

/** What a route asks of its connections (REQ-420); absent means no requirement. */
export interface RouteRequires {
  region?: 'eu' | 'us';
  zeroRetention?: true;
}

export interface RouteVersion {
  alias: string;
  version: number;
  steps: RouteStep[];
  requires?: RouteRequires;
  retired: boolean;
  createdAt: string;
}

export interface RouteHistory {
  alias: string;
  versions: RouteVersion[];
}

export type RouteStepChange =
  | { kind: 'added'; index: number; step: RouteStep }
  | { kind: 'removed'; index: number; step: RouteStep }
  | { kind: 'changed'; index: number; from: RouteStep; to: RouteStep }
  | { kind: 'moved'; from: number; to: number; step: RouteStep };

export interface RouteChange {
  route: RouteVersion;
  previousVersion: number | null;
  changes: RouteStepChange[];
}

export interface RouteInput {
  steps: RouteStep[];
  requires?: RouteRequires;
  expectedVersion?: number;
}

export interface ProviderModel {
  model: string;
  structuredOutput: boolean;
  contextTokens: number | null;
  inputPerMillion: number;
  outputPerMillion: number;
}

const routePath = (alias: string) => `/ai/routes/${encodeURIComponent(alias)}`;

export async function listRoutes(client: ApiClient, signal: AbortSignal): Promise<RouteVersion[]> {
  return (await client.request<RouteVersion[]>('/ai/routes', { ...SESSION, signal })).body;
}

export async function getRouteHistory(
  client: ApiClient,
  alias: string,
  signal: AbortSignal,
): Promise<RouteHistory> {
  return (await client.request<RouteHistory>(routePath(alias), { ...SESSION, signal })).body;
}

export async function saveRoute(
  client: ApiClient,
  alias: string,
  body: RouteInput,
): Promise<RouteChange> {
  return (await client.request<RouteChange>(routePath(alias), { ...SESSION, method: 'POST', body }))
    .body;
}

export async function retireRoute(
  client: ApiClient,
  alias: string,
  expectedVersion: number,
): Promise<RouteChange> {
  return (
    await client.request<RouteChange>(`${routePath(alias)}/retire`, {
      ...SESSION,
      method: 'POST',
      body: { expectedVersion },
    })
  ).body;
}

export async function listConnectionModels(
  client: ApiClient,
  id: string,
  signal: AbortSignal,
): Promise<ProviderModel[]> {
  return (
    await client.request<{ connectionId: string; models: ProviderModel[] }>(
      `/ai/connections/${encodeURIComponent(id)}/models`,
      { ...SESSION, signal },
    )
  ).body.models;
}

/**
 * Each connection's breaker and last 5 minutes, as `GET /ai/connections/health` answers it
 * (REQ-421), restated from packages/clients like the connection itself.
 */
export interface ConnectionHealth {
  connectionId: string;
  state: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  retryInMs: number | null;
  window: {
    calls: number;
    failures: number;
    errorRate: number | null;
    p50Ms: number | null;
    p95Ms: number | null;
  };
}

export interface ConnectionHealthList {
  breaker: boolean;
  windowMs: number;
  connections: ConnectionHealth[];
}

export async function getConnectionHealth(
  client: ApiClient,
  signal: AbortSignal,
): Promise<ConnectionHealthList> {
  return (
    await client.request<ConnectionHealthList>('/ai/connections/health', { ...SESSION, signal })
  ).body;
}
