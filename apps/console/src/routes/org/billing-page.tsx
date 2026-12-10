import { Link } from '@tanstack/react-router';
import { useState, type JSX } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { takeCheckoutOutcome, type CheckoutOutcome } from '../../app/billing-return.js';
import type { BillingInterval } from '@relay/contract';
import {
  UnexpectedRedirectError,
  useBilling,
  useBillingPrices,
  useBillingRedirect,
} from '../../hooks/use-billing.js';
import { IntervalPicker, IntervalSwitch } from './billing-interval.js';
import { SETTINGS_CARD } from '../settings-controls.js';

// Matches the api's dunning grace (REQ-773): after it the org is read-only until paid.
const GRACE_DAYS = 7;

const day = (at: Date): string =>
  at.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

function addDays(iso: string, days: number): Date {
  return new Date(Date.parse(iso) + days * 86_400_000);
}

const RETURNED: Record<CheckoutOutcome, string> = {
  // `?checkout=done` is only where Stripe sends the browser back, and anyone can type it, so it
  // claims nothing about the payment: the plan read from the api says whether it went through.
  done: 'Back from Stripe. The plan changes once Stripe confirms the payment, usually within a minute.',
  cancelled: 'Checkout was cancelled. Nothing was charged.',
};

/** Admin > Limits > Plan and billing (REQ-774): the plan, upgrade through Checkout, the Portal. */
export function BillingPage(): JSX.Element {
  // Read once on mount: a reload of this page shouldn't repeat the message.
  const [outcome] = useState(takeCheckoutOutcome);
  const billing = useBilling(outcome === 'done');
  const redirect = useBillingRedirect();
  const busy = redirect.isPending || redirect.isSuccess;
  const prices = useBillingPrices(billing.data !== undefined && billing.data !== null);
  const [checkoutInterval, setCheckoutInterval] = useState<BillingInterval>('month');
  const [switched, setSwitched] = useState<BillingInterval | null>(null);

  if (billing.isPending) return <Loading />;
  if (billing.error instanceof ApiError && billing.error.status === 403)
    return <p>Only an organization owner, signed in, can manage billing.</p>;
  if (billing.isError)
    return <ErrorBanner error={billing.error} onRetry={() => void billing.refetch()} />;
  if (billing.data === null) return <p>Billing isn’t turned on for this Relay install.</p>;

  const state = billing.data;
  const offered = prices.data?.prices ?? [];
  const current = prices.data?.current_interval ?? null;
  // Checkout waits for the prices: until they answer, the interval the person would pick isn't
  // known. Only an api without the route (null) gets the old body with no interval.
  const pricesKnown = prices.isSuccess;
  const only = offered.length === 1 ? (offered[0]?.interval ?? null) : null;
  const checkoutAs = prices.data === null ? null : (only ?? checkoutInterval);
  const upgrade = (
    <Button
      variant="primary"
      disabled={busy || !pricesKnown}
      onClick={() => {
        if (!pricesKnown) return;
        redirect.mutate({ kind: 'checkout', interval: checkoutAs });
      }}
    >
      Upgrade to Team
    </Button>
  );
  const portal = (label: string) => (
    <Button
      variant={state.status === 'active' ? 'primary' : 'secondary'}
      disabled={busy}
      onClick={() => {
        redirect.mutate({ kind: 'portal' });
      }}
    >
      {label}
    </Button>
  );

  return (
    <div className="grid gap-3">
      {outcome !== null && (
        <p role="status" className="m-0">
          {outcome === 'done' && state.status === 'active'
            ? 'Stripe confirmed the payment. The Team plan is active.'
            : RETURNED[outcome]}
        </p>
      )}
      <section aria-labelledby="billing-plan" className={SETTINGS_CARD}>
        <h2 id="billing-plan" className="m-0 text-base">
          {state.status === 'active' || state.status === 'past_due' ? 'Team plan' : 'Free plan'}
        </h2>
        {state.status === 'none' && (
          <p className="m-0">
            Team raises the limits on runs, members and AI spend. Payment happens on Stripe, so card
            details never reach Relay.
          </p>
        )}
        {state.status === 'active' && (
          <p className="m-0">
            Paid and active
            {current === null ? '' : `, billed ${current === 'month' ? 'monthly' : 'yearly'}`}.
            Invoices, the card and cancelling are on Stripe.
          </p>
        )}
        {switched !== null && (
          <p role="status" className="m-0">
            Switched to {switched === 'month' ? 'monthly' : 'yearly'} billing. The charge is on the
            latest invoice in the Portal.
          </p>
        )}
        {(state.status === 'none' || state.status === 'canceled') && prices.isPending && (
          <p className="m-0 text-sm" role="status">
            Reading the prices...
          </p>
        )}
        {prices.isError && (
          <ErrorBanner error={prices.error} onRetry={() => void prices.refetch()} />
        )}
        {(state.status === 'none' || state.status === 'canceled') && offered.length > 1 && (
          <IntervalPicker
            prices={offered}
            value={checkoutInterval}
            current={null}
            disabled={busy}
            onChange={setCheckoutInterval}
          />
        )}
        {state.status === 'active' && offered.length > 1 && current !== null && (
          <IntervalSwitch
            prices={offered}
            current={current}
            disabled={busy}
            onSwitched={(interval) => {
              setSwitched(interval);
            }}
          />
        )}
        {state.status === 'past_due' && (
          <div role="alert" className="grid gap-1">
            <p className="m-0 font-semibold">
              {state.past_due_since === null
                ? 'The last payment failed.'
                : `The last payment failed on ${day(new Date(state.past_due_since))}.`}
            </p>
            <p className="m-0">
              {state.past_due_since === null
                ? `Update the payment method within ${String(GRACE_DAYS)} days`
                : `Update the payment method by ${day(addDays(state.past_due_since, GRACE_DAYS))}`}
              , or the organization becomes read-only: triggers are refused and everything stays
              readable.
            </p>
          </div>
        )}
        {state.status === 'canceled' && (
          <p className="m-0">The Team subscription ended. The organization is on the free plan.</p>
        )}
        <div className="flex flex-wrap gap-2">
          {(state.status === 'none' || state.status === 'canceled') && upgrade}
          {state.status === 'active' && portal('Manage billing')}
          {state.status === 'past_due' && portal('Update payment method')}
          {state.status === 'canceled' && state.has_customer && portal('Past invoices')}
        </div>
        {redirect.error instanceof UnexpectedRedirectError ? (
          <p role="alert" className="m-0">
            {redirect.error.message}
          </p>
        ) : (
          redirect.error !== null && <ErrorBanner error={redirect.error} />
        )}
      </section>
      <p className="m-0 text-sm text-fg-muted">
        This period’s use against the plan is in{' '}
        <Link to="/settings/admin/$page" params={{ page: 'usage' }}>
          Usage and limits
        </Link>
        .
      </p>
    </div>
  );
}
