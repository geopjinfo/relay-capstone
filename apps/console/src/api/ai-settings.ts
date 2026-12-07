import type { AiBudgetChange, AiBudgetKeyQuery, AiBudgets, AiBudgetUpdate } from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

/**
 * A provider connection as `GET /ai/connections` answers it (REQ-411). The api checks it against
 * the schema in packages/clients; the console takes nothing from that package, so it is restated.
 */
export interface ProviderConnection {
  id: string;
  provider: string;
  baseUrl: string;
  models: string[];
  enabled: boolean;
  keyLastFour: string;
  keyFingerprint: string;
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
