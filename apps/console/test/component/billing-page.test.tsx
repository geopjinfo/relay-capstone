// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { BillingState } from '../../src/api/billing.js';
import { billingNavigation } from '../../src/hooks/use-billing.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const billingOn = () =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_BILLING',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'Billing',
      },
    ],
  });
const NONE: BillingState = { status: 'none', past_due_since: null, has_customer: false };
const realGo = billingNavigation.go;
afterEach(() => {
  billingNavigation.go = realGo;
});

function open(state: BillingState | null, routes: Record<string, Responder> = {}, hash = '') {
  return renderSignedIn({
    hash: hash || '#/settings/admin/billing',
    routes: {
      'GET /ops/flags': billingOn,
      ...(state === null ? {} : { 'GET /billing': () => json(200, state) }),
      ...routes,
    },
  });
}

function leaving(): string[] {
  const went: string[] = [];
  billingNavigation.go = (url) => {
    went.push(url);
  };
  return went;
}

describe('v3 plan and billing (REQ-774)', () => {
  it('REQ-774: the free plan upgrades through Stripe Checkout', async () => {
    const user = userEvent.setup();
    const went = leaving();
    const view = open(NONE, {
      'POST /billing/checkout': () => json(200, { url: 'https://checkout.stripe.com/c/pay_1' }),
    });
    await pageHeading('Plan and billing');
    expect(await screen.findByRole('heading', { name: 'Free plan' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Plan and billing' })).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Upgrade to Team' }));
    await waitFor(() => {
      expect(went).toEqual(['https://checkout.stripe.com/c/pay_1']);
    });
    const call = view.calls.find((c) => c.path === '/billing/checkout');
    expect(call?.body).toBe('{"plan_key":"team"}');
    expect(call?.headers.get('authorization')).toBeNull();
  });

  it('REQ-774: an active plan opens the Customer Portal', async () => {
    const user = userEvent.setup();
    const went = leaving();
    open(
      { status: 'active', past_due_since: null, has_customer: true },
      { 'POST /billing/portal': () => json(200, { url: 'https://billing.stripe.com/p/1' }) },
    );
    expect(await screen.findByRole('heading', { name: 'Team plan' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Upgrade to Team' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Manage billing' }));
    await waitFor(() => {
      expect(went).toEqual(['https://billing.stripe.com/p/1']);
    });
  });

  it('REQ-774: a failed payment shows the read-only date and the fix', async () => {
    open({ status: 'past_due', past_due_since: '2026-12-03T09:00:00.000Z', has_customer: true });
    const alert = within(await screen.findByRole('alert'));
    expect(alert.getByText(/failed on Dec 3, 2026/)).toBeInTheDocument();
    expect(
      alert.getByText(/by Dec 10, 2026, or the organization becomes read-only/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Update payment method' })).toBeInTheDocument();
  });

  it('REQ-774: a canceled plan can upgrade again and still see invoices', async () => {
    open({ status: 'canceled', past_due_since: null, has_customer: true });
    expect(await screen.findByRole('heading', { name: 'Free plan' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upgrade to Team' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Past invoices' })).toBeInTheDocument();
  });

  it('REQ-774: back from Checkout, it says so and asks again until the plan is active', async () => {
    let reads = 0;
    open(
      null,
      {
        'GET /billing': () => {
          reads += 1;
          return json(200, reads === 1 ? NONE : { ...NONE, status: 'active', has_customer: true });
        },
      },
      '#/billing?checkout=done',
    );
    // The return URL can be typed by hand, so it claims no payment until the api reads active.
    expect(await screen.findByText(/Back from Stripe/)).toBeInTheDocument();
    expect(screen.queryByText(/confirmed/)).toBeNull();
    expect(
      await screen.findByRole('heading', { name: 'Team plan' }, { timeout: 8000 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Stripe confirmed the payment.');
    expect(window.location.hash).toBe('#/settings/admin/billing');
  }, 15_000);

  it('REQ-774: a payment link that isn’t on Stripe is refused, not followed', async () => {
    const user = userEvent.setup();
    const went = leaving();
    open(NONE, {
      'POST /billing/checkout': () => json(200, { url: 'https://checkout.stripe.com.evil.test/x' }),
    });
    await user.click(await screen.findByRole('button', { name: 'Upgrade to Team' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/isn’t on Stripe/);
    expect(went).toEqual([]);
  });

  it('REQ-774: a cancelled Checkout says nothing was charged', async () => {
    open(NONE, {}, '#/billing?checkout=cancelled');
    expect(await screen.findByText(/Nothing was charged/)).toBeInTheDocument();
  });

  it('REQ-774: refusals read plainly; without the flag there is no link', async () => {
    const user = userEvent.setup();
    leaving();
    const view = open(NONE, {
      'POST /billing/checkout': () =>
        apiError(400, 'invalid_request', 'The organization already has a live subscription'),
    });
    await user.click(await screen.findByRole('button', { name: 'Upgrade to Team' }));
    expect(await screen.findByText(/already has a live subscription/)).toBeInTheDocument();
    view.unmount();
    const member = open(null, {
      'GET /billing': () =>
        apiError(403, 'forbidden', 'Billing requires a signed-in owner session'),
    });
    expect(await screen.findByText(/Only an organization owner/)).toBeInTheDocument();
    member.unmount();
    renderSignedIn({ hash: '#/settings/admin/billing' });
    expect(await screen.findByText(/isn’t turned on/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Plan and billing' })).toBeNull();
  });
});
