import type {
  SimulationEvent,
  TemplateDetail,
  TemplateInstantiateRequest,
  TemplateInstantiateResponse,
  TemplateList,
} from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

const seg = (id: string): string => encodeURIComponent(id);

/** The checked-in templates (REQ-341); a signed-in session's only, so it never sends a token. */
export async function listTemplates(client: ApiClient, signal: AbortSignal): Promise<TemplateList> {
  return (await client.request<TemplateList>('/templates', { signal, cookieOnly: true })).body;
}

/** One template with its definition, credentials still as placeholders. */
export async function getTemplate(
  client: ApiClient,
  id: string,
  signal: AbortSignal,
): Promise<TemplateDetail> {
  return (
    await client.request<TemplateDetail>(`/templates/${seg(id)}`, { signal, cookieOnly: true })
  ).body;
}

/** A template's named sample on the simulator: its events in order, ending with `end`. */
export async function simulateTemplate(
  client: ApiClient,
  id: string,
  sample: string,
  signal: AbortSignal,
): Promise<SimulationEvent[]> {
  return (
    await client.request<SimulationEvent[]>(`/templates/${seg(id)}/simulate`, {
      method: 'POST',
      body: { sample },
      ndjson: true,
      cookieOnly: true,
      signal,
    })
  ).body;
}

/** Same origin as the api, so the session cookie loads it; drawn at build time, never in React. */
export const thumbnailUrl = (id: string): string => `/templates/${seg(id)}/thumbnail`;

/** Makes a draft workflow from a template (REQ-341); never publishes. */
export async function instantiateTemplate(
  client: ApiClient,
  id: string,
  body: TemplateInstantiateRequest,
): Promise<TemplateInstantiateResponse> {
  return (
    await client.request<TemplateInstantiateResponse>(`/templates/${seg(id)}/instantiate`, {
      method: 'POST',
      body,
      cookieOnly: true,
    })
  ).body;
}
