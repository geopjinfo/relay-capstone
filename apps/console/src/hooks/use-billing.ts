import { useMutation, useQuery } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { getBilling, openPortal, startCheckout } from '../api/billing.js';

/** Leaves the console for Stripe; a test swaps `go`, since jsdom can't navigate away. */
export const billingNavigation: { go: (url: string) => void } = {
  go: (url) => {
    window.location.assign(url);
  },
};

const POLL_MS = 5_000;
const POLLS = 12;

/**
 * The org's billing (REQ-774). After a paid Checkout the plan changes only when Stripe's webhook
 * arrives, so the page asks again every 5 s, for a minute at most, until it reads active.
 */
export function useBilling(awaitingPayment: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: ['billing'],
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
    mutationFn: (to: 'checkout' | 'portal') =>
      to === 'checkout' ? startCheckout(client) : openPortal(client),
    onSuccess: (url) => {
      billingNavigation.go(url);
    },
  });
}
