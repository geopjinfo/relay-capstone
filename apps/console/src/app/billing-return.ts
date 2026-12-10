export type CheckoutOutcome = 'done' | 'cancelled';

// Stripe sends the browser back to `#/billing?checkout=…`, which redirects to the Admin page
// (REQ-774); the outcome is held here across that hop and read once.
let returned: CheckoutOutcome | null = null;

export function rememberCheckoutOutcome(value: string | undefined): void {
  if (value === 'done' || value === 'cancelled') returned = value;
}

export function takeCheckoutOutcome(): CheckoutOutcome | null {
  const value = returned;
  returned = null;
  return value;
}
