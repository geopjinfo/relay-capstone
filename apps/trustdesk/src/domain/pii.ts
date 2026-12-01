import type { TicketContext } from '../services/ports.js';

// What goes to a model, and what a draft may show a customer: no full email, phone or card
// number. Masked forms (`d***@example.com`, `***1203`) don't match these patterns again. Every
// pattern starts only where a run starts and never backtracks across a run, so a long run of
// digits or address characters costs linear time.
const EMAIL =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const CARD = /(?<![\w])(?:\d[ -]?){12,18}\d(?![\w])/g;
// Groups of digits joined by one space, dash or dot (or two spaces), the first maybe `+cc` or `(+cc)`, later
// ones maybe `(area)`. A run can hold several numbers; `phoneSpans` splits it.
const DIGIT_RUN =
  /(?:(?<![\w+.@-])(?:\(\+?\d{1,4}\)|\+?\d+)|(?<![A-Za-z_+.@-])\+\d+)(?:(?:[ .-]| {2})?\(\d{1,5}\)|(?:[ .-]| {2})\d+|(?<=\))\d+)*/g;
const GROUP = /\(?(\+?)(\d+)\)?/g;

export const CARD_REMOVED = '[card number removed]';

export type PiiKind = 'email' | 'phone' | 'card';
const KINDS: readonly PiiKind[] = ['email', 'phone', 'card'];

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

interface Group {
  readonly start: number;
  readonly end: number;
  readonly digits: string;
  readonly plus: boolean;
  readonly plain: boolean;
}

function groupsOf(run: string, offset: number): Group[] {
  const out: Group[] = [];
  for (const m of run.matchAll(GROUP)) {
    const [text, plus = '', ds = ''] = m;
    out.push({
      start: offset + m.index,
      end: offset + m.index + text.length,
      digits: ds,
      plus: plus === '+',
      plain: text === ds,
    });
  }
  return out;
}

const inRange = (v: string, lo: number, hi: number): boolean => Number(v) >= lo && Number(v) <= hi;

/** 2026-10-20, 2026 10 20 or 20-10-2026 starting at group i. */
function isDateAt(g: readonly Group[], i: number): boolean {
  const [a, b, c] = [g[i], g[i + 1], g[i + 2]];
  if (a === undefined || b === undefined || c === undefined) return false;
  if (!a.plain || !b.plain || !c.plain) return false;
  const ymd = a.digits.length === 4 && b.digits.length === 2 && c.digits.length === 2;
  const dmy = a.digits.length === 2 && b.digits.length === 2 && c.digits.length === 4;
  if (ymd) return inRange(a.digits, 1900, 2099) && inRange(b.digits, 1, 12);
  if (dmy) return inRange(c.digits, 1900, 2099) && inRange(b.digits, 1, 12);
  return false;
}

// A number is 10 to 15 digits, or with a `+cc` 7 to 15 after the country code. The shortest
// number that fits is taken, so two numbers written side by side stay two numbers.
function phonesIn(g: readonly Group[]): { start: number; end: number }[] {
  const found: { start: number; end: number }[] = [];
  let i = 0;
  while (i < g.length) {
    if (isDateAt(g, i)) {
      i += 3;
      continue;
    }
    const first = g[i];
    if (first === undefined) break;
    let total = 0;
    let national = 0;
    let end = -1;
    for (let j = i; j < g.length; j += 1) {
      const gj = g[j];
      if (gj === undefined || (j > i && isDateAt(g, j))) break;
      total += gj.digits.length;
      // `+919845011203` is one group: up to 3 of its digits are the country code.
      national += j === i && first.plus ? Math.max(0, gj.digits.length - 3) : gj.digits.length;
      if (total > 15) break;
      if (first.plus ? national >= 7 : total >= 10) {
        end = j;
        break;
      }
    }
    const last = g[end];
    if (last === undefined) {
      i += 1;
      continue;
    }
    found.push({ start: first.start, end: last.end });
    i = end + 1;
  }
  return found;
}

/** Where each phone number in a text is, in order. */
function phoneSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  for (const m of text.matchAll(DIGIT_RUN)) {
    let groups = groupsOf(m[0], m.index);
    // A run followed by a letter ends in a word (`2026-11-12T07`), so its last group isn't a number.
    if (/^[A-Za-z_]/.test(text.slice(m.index + m[0].length))) groups = groups.slice(0, -1);
    spans.push(...phonesIn(groups));
  }
  return spans;
}

function replacePhones(text: string, by: (phone: string) => string): string {
  let out = '';
  let at = 0;
  for (const { start, end } of phoneSpans(text)) {
    out += text.slice(at, start) + by(text.slice(start, end));
    at = end;
  }
  return out + text.slice(at);
}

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
  const masked = text
    .replace(CARD, (m) => (isCard(m) ? CARD_REMOVED : m))
    .replace(EMAIL, (m) => maskEmail(m));
  return replacePhones(masked, maskPhone);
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
  if (phoneSpans(withoutCards).length > 0) found.add('phone');
  return KINDS.filter((k) => found.has(k));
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
