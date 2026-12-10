import { describe, expect, it } from 'vitest';
import { isStripeUrl } from '../../../src/hooks/use-billing.js';

describe('billing redirect allowlist (REQ-774)', () => {
  it('REQ-774: follows only https Checkout and Portal links on Stripe', () => {
    expect(isStripeUrl('https://checkout.stripe.com/c/pay_1')).toBe(true);
    expect(isStripeUrl('https://billing.stripe.com/p/session_1')).toBe(true);
    for (const url of [
      'http://checkout.stripe.com/c/pay_1',
      'https://checkout.stripe.com:8443/c/pay_1',
      'https://checkout.stripe.com.evil.test/c',
      'https://evil.test/?checkout.stripe.com',
      'https://user@evil.test',
      'javascript:alert(1)',
      '/settings/admin/billing',
      'not a url',
    ]) {
      expect(isStripeUrl(url), url).toBe(false);
    }
  });
});
