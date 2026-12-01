import type { TicketContext } from '../services/ports.js';

// What goes to a model, and what a draft may show a customer: no full email, phone or card
// number. Masked forms (`d***@example.com`, `***1203`) don't match these patterns again.
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const CARD = /(?<![\w])(?:\d[ -]?){12,18}\d(?![\w])/g;
const PHONE = /(?<![\w+])(?:\+\d{1,3}[ -]?)?\d[\d -]{5,}\d(?![\w])/g;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const CARD_REMOVED = '[card number removed]';

export type PiiKind = 'email' | 'phone' | 'card';

const digits = (s: string): string => s.replace(/\D/g, '');

function luhn(number: string): boolean {
  let sum = 0;
  for (let i = 0; i < number.length; i += 1) {
    let d = Number(number[number.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const isCard = (match: string): boolean => {
  const d = digits(match);
  return d.length >= 13 && d.length <= 19 && luhn(d);
};

const isPhone = (match: string): boolean => {
  const n = digits(match).length;
  return n >= 7 && n <= 15 && !ISO_DATE.test(match.trim());
};

export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

export function maskPhone(phone: string): string {
  const d = digits(phone);
  return d.length >= 7 ? `***${d.slice(-4)}` : '***';
}

/** Masks every email, phone and card number found in free text. */
export function maskText(text: string): string {
  return text
    .replace(CARD, (m) => (isCard(m) ? CARD_REMOVED : m))
    .replace(EMAIL, (m) => maskEmail(m))
    .replace(PHONE, (m) => (isPhone(m) ? maskPhone(m) : m));
}

/** The kinds of unmasked personal data in a text, in a fixed order; empty when clean. */
export function findPiiLeaks(text: string): PiiKind[] {
  const found = new Set<PiiKind>();
  const withoutCards = text.replace(CARD, (m) => {
    if (!isCard(m)) return m;
    found.add('card');
    return ' ';
  });
  if (withoutCards.match(EMAIL) !== null) found.add('email');
  for (const m of withoutCards.match(PHONE) ?? []) if (isPhone(m)) found.add('phone');
  return (['email', 'phone', 'card'] as const).filter((k) => found.has(k));
}

/**
 * The context a model may see (REQ-547): the customer's email and phone masked, and every
 * email, phone and card number in ticket text masked. Orders carry no street or card data.
 */
export function maskContext(ctx: TicketContext): TicketContext {
  const { phone, ...customer } = ctx.customer;
  return {
    ticket: {
      ...ctx.ticket,
      subject: maskText(ctx.ticket.subject),
      body: maskText(ctx.ticket.body),
    },
    customer: {
      ...customer,
      email: maskEmail(customer.email),
      ...(phone === undefined ? {} : { phone: maskPhone(phone) }),
    },
    order: ctx.order,
    recent_orders: ctx.recent_orders,
    history: ctx.history.map((t) => ({ ...t, subject: maskText(t.subject) })),
  };
}
