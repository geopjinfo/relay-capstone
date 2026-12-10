import { useMutation, useQuery } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { getBilling, openPortal, startCheckout } from '../api/billing.js';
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
    mutationFn: async (to: 'checkout' | 'portal') => {
      const url = await (to === 'checkout' ? startCheckout(client) : openPortal(client));
      if (!isStripeUrl(url)) throw new UnexpectedRedirectError();
      return url;
    },
    onSuccess: (url) => {
      billingNavigation.go(url);
    },
  });
}
