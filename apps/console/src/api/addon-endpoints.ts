import type { DemoAddons, DemoChatResponse, DemoCompileResponse } from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

/**
 * The add-ons on the caller's own model key (REQ-653): under `/demo/addons` with the visitor
 * token on the Try page, under `/addons` with the session everywhere else.
 */
export type AddonBase = '/demo/addons' | '/addons';

// A compile can take two model calls (one repair); the api gives each up to a minute.
const ADDON_TIMEOUT_MS = 130_000;

export async function getAddons(
  client: ApiClient,
  base: AddonBase,
  signal?: AbortSignal,
): Promise<DemoAddons> {
  return (await client.request<DemoAddons>(base, signal === undefined ? {} : { signal })).body;
}

export async function compileWithKey(
  client: ApiClient,
  base: AddonBase,
  providerKey: string,
  body: { description: string; model: string },
): Promise<DemoCompileResponse> {
  return (
    await client.request<DemoCompileResponse>(`${base}/compile`, {
      method: 'POST',
      body,
      providerKey,
      timeoutMs: ADDON_TIMEOUT_MS,
    })
  ).body;
}

export async function chatWithKey(
  client: ApiClient,
  base: AddonBase,
  providerKey: string,
  body: { prompt: string; model: string },
): Promise<DemoChatResponse> {
  return (
    await client.request<DemoChatResponse>(`${base}/chat`, {
      method: 'POST',
      body,
      providerKey,
      timeoutMs: ADDON_TIMEOUT_MS,
    })
  ).body;
}
