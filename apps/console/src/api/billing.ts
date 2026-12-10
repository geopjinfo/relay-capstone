import { ApiError, type ApiClient } from './api-fetch.js';

// The billing contract lands with its routes (REQ-771); the console keeps its own copy of the
// shapes it reads, as it bundles no contract Zod.
export interface BillingState {
  status: 'none' | 'active' | 'past_due' | 'canceled';
  past_due_since: string | null;
  has_customer: boolean;
}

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
  const init = { method: 'POST', body: { plan_key: 'team' }, cookieOnly: true } as const;
  return (await client.request<{ url: string }>('/billing/checkout', init)).body.url;
}

export async function openPortal(client: ApiClient): Promise<string> {
  const init = { method: 'POST', cookieOnly: true } as const;
  return (await client.request<{ url: string }>('/billing/portal', init)).body.url;
}
