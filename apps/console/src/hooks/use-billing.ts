import type { BillingInterval } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import {
  changeBilling,
  getBilling,
  getBillingPrices,
  openPortal,
  previewBilling,
  startCheckout,
} from '../api/billing.js';
import { queryKeys } from './query-keys.js';

/** Leaves the console for Stripe; a test swaps `go`, since jsdom can't navigate away. */
export const billingNavigation: { go: (url: string) => void } = {
  go: (url) => {
    window.location.assign(url);
  },
};

// Checkout and the Portal live only on these hosts; anything else the api answers is refused
// rather than followed, so a bad or tampered answer can't send the browser elsewhere.
const STRIPE_HOSTS: ReadonlySet<string> = new Set(['checkout.stripe.com', 'billing.stripe.com']);

export function isStripeUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.protocol === 'https:' && parsed.port === '' && STRIPE_HOSTS.has(parsed.hostname);
}

export class UnexpectedRedirectError extends Error {
  constructor() {
    super('The api answered a payment link that isn’t on Stripe, so the console didn’t open it.');
    this.name = 'UnexpectedRedirectError';
  }
}

const POLL_MS = 5_000;
const POLLS = 12;

/**
 * The org's billing (REQ-774). After a paid Checkout the plan changes only when Stripe's webhook
 * arrives, so the page asks again every 5 s, for a minute at most, until it reads active.
 */
export function useBilling(awaitingPayment: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.billing(),
    queryFn: ({ signal }) => getBilling(client, signal),
    retry: false,
    refetchInterval: (query) =>
      awaitingPayment &&
      query.state.data?.status !== 'active' &&
      query.state.dataUpdateCount <= POLLS
        ? POLL_MS
        : false,
  });
}

/** Checkout or the Portal: the api answers a Stripe URL and the browser goes there. */
export function useBillingRedirect() {
  const { client } = useApi();
  return useMutation({
    mutationFn: async (
      to: { kind: 'checkout'; interval: BillingInterval | null } | { kind: 'portal' },
    ) => {
      const url = await (to.kind === 'checkout'
        ? startCheckout(client, to.interval)
        : openPortal(client));
      if (!isStripeUrl(url)) throw new UnexpectedRedirectError();
      return url;
    },
    onSuccess: (url) => {
      billingNavigation.go(url);
    },
  });
}

/** The prices behind the monthly/yearly toggle (REQ-771); off until billing reads non-null. */
export function useBillingPrices(enabled: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.billingPrices(),
    queryFn: ({ signal }) => getBillingPrices(client, signal),
    enabled,
    retry: false,
  });
}

/**
 * Moving a live subscription to the other interval: preview what it charges now, then apply that
 * preview. The change sends the preview's proration time, so the charge matches what was shown.
 */
export function useIntervalChange() {
  const { client } = useApi();
  const cache = useQueryClient();
  const preview = useMutation({
    mutationFn: (interval: BillingInterval) =>
      previewBilling(client, { plan_key: 'team', interval }),
  });
  const change = useMutation({
    mutationFn: (to: { interval: BillingInterval; prorationDate: number }) =>
      changeBilling(client, {
        plan_key: 'team',
        interval: to.interval,
        proration_date: to.prorationDate,
      }),
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.billing() });
      // The prices read carries `current_interval`, which the change just moved.
      await cache.invalidateQueries({ queryKey: queryKeys.billingPrices() });
    },
  });
  return { preview, change };
}
