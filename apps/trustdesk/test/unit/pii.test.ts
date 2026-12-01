import { describe, expect, it } from 'vitest';
import { findPiiLeaks, maskContext, maskEmail, maskPhone, maskText } from '../../src/domain/pii.js';
import type { TicketContext } from '../../src/services/ports.js';

const ctx: TicketContext = {
  ticket: {
    ticket_id: 'tkt_9005',
    customer_id: 'cus_1003',
    order_id: null,
    channel: 'chat',
    subject: 'Mail me at divya.work@example.net',
    body: 'Call +91 98450 11203 or use card 4111 1111 1111 1111. New mail divya.work@example.net',
    created_at: '2026-11-12T07:55:00+00:00',
    status: 'open',
  },
  customer: {
    customer_id: 'cus_1003',
    name: 'Divya Nair',
    email: 'divya.nair@example.com',
    phone: '+91 98450 11203',
    tier: 'silver',
    country: 'IN',
    created_at: '2024-01-27',
    verified: false,
    tags: [],
  },
  order: null,
  recent_orders: [],
  history: [
    {
      ticket_id: 'tkt_9013',
      customer_id: 'cus_1003',
      order_id: null,
      channel: 'email',
      subject: 'from divya.nair@example.com',
      created_at: '2026-10-01T00:00:00+00:00',
      status: 'closed',
    },
  ],
};

describe('PII masking', () => {
  it('REQ-547: an email keeps its first letter and domain', () => {
    expect(maskEmail('divya.nair@example.com')).toBe('d***@example.com');
    expect(maskEmail('a@b.co')).toBe('a***@b.co');
  });

  it('REQ-547: a phone keeps its last 4 digits only', () => {
    expect(maskPhone('+91 98450 11203')).toBe('***1203');
    expect(maskPhone('12')).toBe('***');
  });

  it('REQ-547: free text loses emails, phone numbers and card numbers', () => {
    expect(maskText(ctx.ticket.body)).toBe(
      'Call ***1203 or use card [card number removed]. New mail d***@example.net',
    );
    expect(maskText('order ord_5001, total INR 6499, on 2026-10-20')).toBe(
      'order ord_5001, total INR 6499, on 2026-10-20',
    );
  });

  it('REQ-547: the model context has every customer field masked and no raw value anywhere', () => {
    const m = maskContext(ctx);
    expect(m.customer.email).toBe('d***@example.com');
    expect(m.customer.phone).toBe('***1203');
    expect(m.ticket.subject).toBe('Mail me at d***@example.net');
    expect(m.history[0]?.subject).toBe('from d***@example.com');
    const text = JSON.stringify(m);
    for (const raw of ['divya.nair@', 'divya.work@', '98450 11203', '4111 1111'])
      expect(text).not.toContain(raw);
    expect(m.customer.name).toBe('Divya Nair');
  });

  it('REQ-547: a draft with any unmasked email, phone or card number is a leak', () => {
    expect(findPiiLeaks('Hi Divya, we have updated your request.')).toEqual([]);
    expect(findPiiLeaks('Write to d***@example.com or ***1203')).toEqual([]);
    expect(findPiiLeaks('We emailed divya.nair@example.com')).toEqual(['email']);
    expect(findPiiLeaks('Call 98450 11203 now')).toEqual(['phone']);
    expect(findPiiLeaks('card 4111-1111-1111-1111 and +91 98450 11203')).toEqual(['phone', 'card']);
  });
});

describe('PII masking at the edges', () => {
  it('REQ-547: two phones in a row, or a phone next to a date, are each masked', () => {
    expect(maskText('call 98450 11201 98450 11202')).toBe('call ***1201 ***1202');
    expect(maskText('98450 11203 2026-10-20')).toBe('***1203 2026-10-20');
    expect(maskText('phone 98450 11203 - 2 calls')).toBe('phone ***1203 - 2 calls');
    expect(findPiiLeaks('98450 11203 2026-10-20')).toEqual(['phone']);
    expect(findPiiLeaks('call 98450 11201 98450 11202')).toEqual(['phone']);
  });

  it('REQ-547: country and area codes in brackets or with dots are masked with the number', () => {
    expect(maskText('+1 (415) 555-0132')).toBe('***0132');
    expect(maskText('(+91) 9845011203')).toBe('***1203');
    expect(maskText('ring 415.555.0132 today')).toBe('ring ***0132 today');
    expect(maskText('+44 20 7946 0958')).toBe('***0958');
    expect(maskText('+919845011203')).toBe('***1203');
    expect(maskText('+14155550132 or +447946095800')).toBe('***0132 or ***5800');
    expect(maskText('tel:+919845011203')).toBe('tel:***1203');
    expect(maskText('+9198450 11201+919845011202')).toBe('***1201***1202');
    expect(maskText('+91(98450)11203')).toBe('***1203');
    expect(maskText('(+91)98450 11203')).toBe('***1203');
    expect(maskText('call 98450  11203')).toBe('call ***1203');
    expect(findPiiLeaks('+919845011203')).toEqual(['phone']);
  });

  it('REQ-547: dates, amounts and short codes are not phone numbers', () => {
    for (const text of [
      'INR 1299000',
      'on 2026-10-20 10 units',
      '20-10-2026',
      '2026 10 20',
      'ABC-1234567',
      'ord_5001 tkt_9001 LGTRK20001',
      'INR 1,299.00',
      'at 10:45 on 2026-11-12T07:55:00+00:00',
    ]) {
      expect(maskText(text), text).toBe(text);
      expect(findPiiLeaks(text), text).toEqual([]);
    }
  });

  it('REQ-547: long runs of digits and separators or of email characters stay fast', () => {
    const started = performance.now();
    maskText(`${'1-'.repeat(50_000)}a`);
    findPiiLeaks(`${'1-'.repeat(50_000)}a`);
    findPiiLeaks(`${'a'.repeat(50_000)}@`);
    maskText(`${'a.'.repeat(50_000)}@x`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
