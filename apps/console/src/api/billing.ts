import type { BillingCheckoutRequest, BillingRedirect, BillingState } from '@relay/contract';
import { ApiError, type ApiClient } from './api-fetch.js';

/** `GET /billing`; null where billing isn't on (the route is absent). */
export async function getBilling(
  client: ApiClient,
  signal: AbortSignal,
): Promise<BillingState | null> {
  try {
    return (await client.request<BillingState>('/billing', { signal, cookieOnly: true })).body;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** A Stripe-hosted page to send the browser to. */
export async function startCheckout(client: ApiClient): Promise<string> {
  const body: BillingCheckoutRequest = { plan_key: 'team' };
  const init = { method: 'POST', body, cookieOnly: true } as const;
  return (await client.request<BillingRedirect>('/billing/checkout', init)).body.url;
}

export async function openPortal(client: ApiClient): Promise<string> {
  const init = { method: 'POST', cookieOnly: true } as const;
  return (await client.request<BillingRedirect>('/billing/portal', init)).body.url;
}
