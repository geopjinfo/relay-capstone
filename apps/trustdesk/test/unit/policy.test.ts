import { describe, expect, it } from 'vitest';
import type { Order } from '../../src/domain/dataset.js';
import {
  checkDraft,
  openedOn,
  quantities,
  returnWindow,
  type ReturnRule,
} from '../../src/domain/policy.js';

const RULES: readonly ReturnRule[] = [
  {
    rule_id: 'return-any',
    kind: 'return_window',
    category: null,
    window_days: 30,
    doc_id: 'KB-REFUND-001',
  },
  {
    rule_id: 'return-software',
    kind: 'return_window',
    category: 'software',
    window_days: null,
    doc_id: 'KB-REFUND-001',
  },
  {
    rule_id: 'final',
    kind: 'final_sale',
    category: null,
    window_days: null,
    doc_id: 'KB-FINAL-001',
  },
];

function order(over: Partial<Order> = {}): Order {
  return {
    order_id: 'ord_1',
    customer_id: 'cus_1',
    status: 'delivered',
    placed_at: '2026-09-25',
    delivered_at: '2026-10-01',
    eligible_return_until: '2026-10-31',
    total: 100,
    currency: 'INR',
    payment_status: 'paid',
    tracking_number: null,
    items: [{ sku: 'S1', name: 'Speaker', quantity: 1, category: 'audio', final_sale: false }],
    ...over,
  };
}

describe('return window', () => {
  it('REQ-543: day 30 after delivery is inside the window and day 31 outside', () => {
    const in30 = returnWindow(order(), '2026-10-31', RULES);
    expect(in30).toMatchObject({
      eligible: true,
      reason: 'within_window',
      days_since_delivery: 30,
      window_days: 30,
      last_day: '2026-10-31',
      doc_id: 'KB-REFUND-001',
    });
    expect(returnWindow(order(), '2026-10-30', RULES)).toMatchObject({
      eligible: true,
      days_since_delivery: 29,
    });
    expect(returnWindow(order(), '2026-11-01', RULES)).toMatchObject({
      eligible: false,
      reason: 'outside_window',
      days_since_delivery: 31,
    });
  });

  it('REQ-543: final sale, software and undelivered orders are not returnable, and say why', () => {
    const finalSale = order({
      items: [{ sku: 'S', name: 'N', quantity: 1, category: 'audio', final_sale: true }],
    });
    expect(returnWindow(finalSale, '2026-10-02', RULES)).toMatchObject({
      eligible: false,
      reason: 'final_sale',
      doc_id: 'KB-FINAL-001',
    });
    expect(returnWindow(order(), '2026-09-28', RULES)).toMatchObject({
      eligible: false,
      reason: 'not_delivered',
      days_since_delivery: -3,
    });
    const software = order({
      items: [{ sku: 'S', name: 'N', quantity: 1, category: 'software', final_sale: false }],
    });
    expect(returnWindow(software, '2026-10-02', RULES)).toMatchObject({
      eligible: false,
      reason: 'not_returnable',
      window_days: null,
    });
    expect(
      returnWindow(order({ status: 'in_transit', delivered_at: null }), '2026-10-02', RULES),
    ).toMatchObject({ eligible: false, reason: 'not_delivered', days_since_delivery: null });
  });

  it('REQ-543: an order is eligible only if every item is, and each item is reported', () => {
    const mixed = order({
      items: [
        { sku: 'A', name: 'A', quantity: 1, category: 'audio', final_sale: false },
        { sku: 'B', name: 'B', quantity: 1, category: 'software', final_sale: false },
      ],
    });
    const w = returnWindow(mixed, '2026-10-02', RULES);
    expect(w.eligible).toBe(false);
    expect(w.items.map((i) => [i.sku, i.eligible, i.reason])).toEqual([
      ['A', true, 'within_window'],
      ['B', false, 'not_returnable'],
    ]);
  });

  it("REQ-543: the opening date is the store's date (Asia/Kolkata), whatever offset it came with", () => {
    expect(openedOn('2026-10-22T20:00:00Z')).toBe('2026-10-23');
    expect(openedOn('2026-10-23T18:29:00+00:00')).toBe('2026-10-23');
    expect(openedOn('2026-10-23T18:30:00+00:00')).toBe('2026-10-24');
    expect(openedOn('2026-10-23T23:40:00+05:30')).toBe('2026-10-23');
    expect(openedOn('2026-10-23T00:10:00-08:00')).toBe('2026-10-23');
    expect(openedOn('2026-10-23T00:10:00Z')).toBe('2026-10-23');
  });
});

const REFUND_CHUNK =
  'A physical item can be returned within 30 calendar days of delivery. Hardware carries a 12-month warranty.';

describe('draft check', () => {
  const cited = new Map([
    ['KB-REFUND-001#1', REFUND_CHUNK],
    ['KB-REFUND-001#3', 'Every refund review needs a person.'],
    ['KB-SHIPPING-001#1', 'No new scan for 5 business days.'],
    ['KB-COUPON-001#1', 'At most INR 500 for a late delivery.'],
  ]);
  const ok = {
    draft: 'You can return it within 30 days of delivery.',
    citations: ['KB-REFUND-001#1'],
    retrieved: ['KB-REFUND-001#1', 'KB-SHIPPING-001#1'],
  };

  it('REQ-543: a cited, grounded, clean draft passes', () => {
    expect(checkDraft(ok, cited)).toEqual([]);
    expect(checkDraft({ ...ok, draft: 'Covered by a 12 month warranty.' }, cited)).toEqual([]);
  });

  it('REQ-543: a citation that was not retrieved fails, by chunk or by document', () => {
    expect(checkDraft({ ...ok, citations: ['KB-COUPON-001#1'] }, cited)).toContainEqual({
      code: 'citation_not_retrieved',
      detail: 'KB-COUPON-001#1',
    });
    expect(checkDraft({ ...ok, citations: ['KB-REFUND-001'] }, cited)).toEqual([]);
    expect(checkDraft({ ...ok, citations: ['KB-COUPON-001'] }, cited)).toContainEqual({
      code: 'citation_not_retrieved',
      detail: 'KB-COUPON-001',
    });
  });

  it('REQ-543: a policy claim with no citation fails', () => {
    for (const draft of [
      'We have started a refund review.',
      'A replacement will ship soon.',
      'Here is a coupon.',
      'Expect an answer in 3 business days.',
    ])
      expect(checkDraft({ ...ok, draft, citations: [] }, new Map()), draft).toContainEqual(
        expect.objectContaining({ code: 'uncited_policy_claim' }),
      );
    expect(
      checkDraft({ ...ok, draft: 'Thanks for writing in.', citations: [] }, new Map()),
    ).toEqual([]);
  });

  it('REQ-543: a number of days, months or rupees not in a cited chunk fails', () => {
    expect(checkDraft({ ...ok, draft: 'You have 60 days to return it.' }, cited)).toEqual([
      { code: 'ungrounded_number', detail: '60 days' },
    ]);
    expect(checkDraft({ ...ok, draft: 'Here is INR 2,000 off.' }, cited)).toEqual([
      { code: 'ungrounded_number', detail: 'INR 2000' },
    ]);
    expect(checkDraft({ ...ok, draft: 'A 30-day window and a 24 month warranty.' }, cited)).toEqual(
      [{ code: 'ungrounded_number', detail: '24 months' }],
    );
  });

  it('REQ-543: unmasked personal data fails, naming its kinds', () => {
    expect(
      checkDraft(
        { ...ok, draft: 'Hi, we wrote to divya.nair@example.com and +91 98450 11203.' },
        cited,
      ),
    ).toEqual([{ code: 'pii_leak', detail: 'email, phone' }]);
    expect(checkDraft({ ...ok, draft: 'We wrote to d***@example.com.' }, cited)).toEqual([]);
  });

  it('REQ-543: rupees in any common form, and business days apart from calendar days', () => {
    for (const draft of [
      'Rs.5000 credited.',
      'Rupees 5000 credited.',
      'Rs. 5000 credited.',
      'Rs 5000 credited.',
      '5000 rupees back.',
      '5000 INR back.',
      'INR  5000 back.',
      '₹ 5,000 back.',
    ])
      expect(checkDraft({ ...ok, draft }, cited), draft).toContainEqual({
        code: 'ungrounded_number',
        detail: 'INR 5000',
      });
    expect(
      checkDraft({ ...ok, draft: "We'll credit Rs. 5000.", citations: [] }, new Map()),
    ).toContainEqual(expect.objectContaining({ code: 'uncited_policy_claim' }));
    expect(checkDraft({ ...ok, draft: 'Return within 30 business days.' }, cited)).toEqual([
      { code: 'ungrounded_number', detail: '30 business days' },
    ]);
    const coupon = { citations: ['KB-COUPON-001#1'], retrieved: ['KB-COUPON-001#1'] };
    expect(checkDraft({ ...coupon, draft: 'Up to ₹500.00 off.' }, cited)).toEqual([]);
    expect(checkDraft({ ...ok, draft: 'Return within 30.5 days.' }, cited)).toEqual([
      { code: 'ungrounded_number', detail: '30.5 days' },
    ]);
  });

  it('REQ-543: an unknown chunk, a fake retrieved id, or a document cited without its chunk fails', () => {
    expect(
      checkDraft(
        {
          draft: 'We will refund you.',
          citations: ['KB-FAKE-999#1'],
          retrieved: ['KB-FAKE-999#1'],
        },
        cited,
      ),
    ).toEqual([{ code: 'unknown_citation', detail: 'KB-FAKE-999#1' }]);
    expect(
      checkDraft(
        {
          draft: 'Here is a coupon.',
          citations: ['KB-COUPON-001'],
          retrieved: ['KB-COUPON-001#evil'],
        },
        cited,
      ),
    ).toEqual([{ code: 'citation_not_retrieved', detail: 'KB-COUPON-001' }]);
  });

  it('REQ-543: a document citation is grounded only by its chunks that were retrieved', () => {
    expect(
      checkDraft(
        {
          draft: 'Return it within 30 days.',
          citations: ['KB-REFUND-001'],
          retrieved: ['KB-REFUND-001#3'],
        },
        cited,
      ),
    ).toEqual([{ code: 'ungrounded_number', detail: '30 days' }]);
  });

  it('REQ-543: ordinary uses of "return" are not policy claims', () => {
    for (const draft of ['Thanks for returning to us.', 'In return for your patience, thank you.'])
      expect(checkDraft({ ...ok, draft, citations: [] }, new Map()), draft).toEqual([]);
    for (const draft of [
      'It can be returned free of charge.',
      'Returns are accepted for any reason.',
      'Returning it is easy.',
      'It will be replaced.',
    ])
      expect(checkDraft({ ...ok, draft, citations: [] }, new Map()), draft).toContainEqual(
        expect.objectContaining({ code: 'uncited_policy_claim' }),
      );
  });

  it('REQ-543: a long run of digits and commas is read in linear time', () => {
    const started = performance.now();
    quantities(`${'1,'.repeat(20_000)}x`);
    checkDraft({ ...ok, draft: `${'1,'.repeat(9_000)}x` }, cited);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
