import { describe, expect, it } from 'vitest';
import { money, previewLine, yearlySaving } from '../../../src/routes/org/billing-interval.js';

const month = {
  plan_key: 'team' as const,
  interval: 'month' as const,
  amount: 2000,
  currency: 'usd',
};
const year = {
  plan_key: 'team' as const,
  interval: 'year' as const,
  amount: 20000,
  currency: 'usd',
};

describe('billing interval helpers', () => {
  it('REQ-771: amounts use the currency’s own minor unit', () => {
    expect(money(2000, 'usd')).toBe('$20.00');
    expect(money(2000, 'jpy')).toBe('¥2,000');
    expect(money(0, 'eur')).toBe('€0.00');
  });

  it('REQ-771: the yearly saving is a whole percent, and only when there is one', () => {
    expect(yearlySaving([month, year])).toBe(17);
    expect(yearlySaving([month, { ...year, amount: 24000 }])).toBeNull();
    expect(yearlySaving([month])).toBeNull();
    expect(yearlySaving([month, { ...year, currency: 'eur' }])).toBeNull();
  });

  it('REQ-771: the preview line names the charge, the credit, or the leftover credit', () => {
    const base = { mode: 'change' as const, currency: 'usd', proration_date: 1 };
    expect(previewLine({ ...base, amount_due: 18356, credit: -1644 }, 'month')).toBe(
      'Switching now charges $183.56 today, after $16.44 back for the unused part of this month.',
    );
    expect(previewLine({ ...base, amount_due: 2000, credit: 0 }, 'year')).toBe(
      'Switching now charges $20.00 today.',
    );
    expect(previewLine({ ...base, amount_due: -15000, credit: -17000 }, 'year')).toBe(
      'Switching now leaves $150.00 as credit toward the next invoices, after $170.00 back for the unused part of this year.',
    );
    // No credit line when there is none, and a stray positive credit shows as none.
    expect(previewLine({ ...base, amount_due: -500, credit: 0 }, 'month')).toBe(
      'Switching now leaves $5.00 as credit toward the next invoices.',
    );
    expect(previewLine({ ...base, amount_due: 2000, credit: 300 }, 'month')).toBe(
      'Switching now charges $20.00 today.',
    );
  });
});
