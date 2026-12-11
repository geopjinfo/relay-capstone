import type {
  BillingChangeRequest,
  BillingCheckoutRequest,
  BillingInterval,
  BillingPreview,
  BillingPreviewRequest,
  BillingPrices,
  BillingRedirect,
  BillingState,
} from '@relay/contract';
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
export async function startCheckout(
  client: ApiClient,
  interval: BillingInterval | null,
): Promise<string> {
  // No interval when the api lists no prices: an older api takes the body without one.
  const body: BillingCheckoutRequest =
    interval === null ? { plan_key: 'team' } : { plan_key: 'team', interval };
  const init = { method: 'POST', body, cookieOnly: true } as const;
  return (await client.request<BillingRedirect>('/billing/checkout', init)).body.url;
}

export async function openPortal(client: ApiClient): Promise<string> {
  const init = { method: 'POST', cookieOnly: true } as const;
  return (await client.request<BillingRedirect>('/billing/portal', init)).body.url;
}

/** `GET /billing/prices` (REQ-771); null on an api without interval choice. */
export async function getBillingPrices(
  client: ApiClient,
  signal: AbortSignal,
): Promise<BillingPrices | null> {
  try {
    const init = { signal, cookieOnly: true } as const;
    return (await client.request<BillingPrices>('/billing/prices', init)).body;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function previewBilling(
  client: ApiClient,
  body: BillingPreviewRequest,
): Promise<BillingPreview> {
  const init = { method: 'POST', body, cookieOnly: true } as const;
  return (await client.request<BillingPreview>('/billing/preview', init)).body;
}

export async function changeBilling(client: ApiClient, body: BillingChangeRequest): Promise<void> {
  const init = { method: 'POST', body, cookieOnly: true } as const;
  await client.request('/billing/change', init);
}
