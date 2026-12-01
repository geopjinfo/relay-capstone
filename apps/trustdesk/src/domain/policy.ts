import type { Order } from './dataset.js';
import { findPiiLeaks } from './pii.js';

/** A return-window rule; a null category applies to any item, a null window means no returns. */
export interface ReturnRule {
  readonly rule_id: string;
  readonly category: string | null;
  readonly window_days: number | null;
  readonly doc_id: string;
}

export type WindowReason =
  | 'within_window'
  | 'outside_window'
  | 'final_sale'
  | 'not_returnable'
  | 'not_delivered'
  | 'no_order';

interface Verdict {
  readonly eligible: boolean;
  readonly reason: WindowReason;
  readonly window_days: number | null;
  readonly last_day: string | null;
  readonly doc_id: string;
}

export interface ItemWindow extends Verdict {
  readonly sku: string;
  readonly category: string;
}

export interface ReturnWindow extends Verdict {
  readonly order_id: string;
  readonly delivered_at: string | null;
  readonly opened_on: string;
  readonly days_since_delivery: number | null;
  readonly items: readonly ItemWindow[];
}

const DAY_MS = 86_400_000;
const dayNumber = (isoDate: string): number => Date.parse(`${isoDate}T00:00:00Z`) / DAY_MS;
const isoDay = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10);

/** Policy dates are the store's: INR prices, an Indian support desk. */
export const STORE_TIME_ZONE = 'Asia/Kolkata';
// en-CA formats a date as YYYY-MM-DD.
const STORE_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: STORE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * The calendar date a ticket was opened on, in the store's time zone. Postgres keeps the instant,
 * not the offset it was written with, so the store's zone is the one fixed reading.
 */
export function openedOn(createdAt: string): string {
  return STORE_DATE.format(new Date(createdAt));
}

/** The rule for a category: its own if there is one, else the one for any item. */
function ruleFor(category: string, rules: readonly ReturnRule[]): ReturnRule | undefined {
  return rules.find((r) => r.category === category) ?? rules.find((r) => r.category === null);
}

/**
 * Whether an order can be returned, counted from delivery to the day the ticket was opened
 * (KB-REFUND-001). Day 30 is the last day in a 30-day window.
 */
export function returnWindow(
  order: Order,
  opened: string,
  rules: readonly ReturnRule[],
): ReturnWindow {
  const fallbackDoc = rules[0]?.doc_id ?? 'KB-REFUND-001';
  const delivered = order.delivered_at;
  const days = delivered === null ? null : dayNumber(opened) - dayNumber(delivered);
  const items: ItemWindow[] = order.items.map((item) => {
    const rule = ruleFor(item.category, rules);
    const doc_id = rule?.doc_id ?? fallbackDoc;
    const base = { sku: item.sku, category: item.category, doc_id };
    const windowDays = rule?.window_days ?? null;
    if (item.final_sale)
      return { ...base, eligible: false, reason: 'final_sale', window_days: null, last_day: null };
    if (windowDays === null)
      return {
        ...base,
        eligible: false,
        reason: 'not_returnable',
        window_days: null,
        last_day: null,
      };
    if (delivered === null || days === null)
      return {
        ...base,
        eligible: false,
        reason: 'not_delivered',
        window_days: windowDays,
        last_day: null,
      };
    const last_day = isoDay(dayNumber(delivered) + windowDays);
    const inside = days <= windowDays;
    return {
      ...base,
      eligible: inside,
      reason: inside ? 'within_window' : 'outside_window',
      window_days: windowDays,
      last_day,
    };
  });
  // The order-level answer is its first ineligible item's, or the first item's when all pass.
  const lead = items.find((i) => !i.eligible) ?? items[0];
  return {
    order_id: order.order_id,
    delivered_at: delivered,
    opened_on: opened,
    days_since_delivery: days,
    eligible: lead?.eligible ?? false,
    reason: lead?.reason ?? 'not_returnable',
    window_days: lead?.window_days ?? null,
    last_day: lead?.last_day ?? null,
    doc_id: lead?.doc_id ?? fallbackDoc,
    items,
  };
}

export interface DraftToCheck {
  readonly draft: string;
  readonly citations: readonly string[];
  readonly retrieved: readonly string[];
}

export type DraftIssueCode =
  'citation_not_retrieved' | 'uncited_policy_claim' | 'ungrounded_number' | 'pii_leak';

export interface DraftIssue {
  readonly code: DraftIssueCode;
  readonly detail: string;
}

const POLICY_WORDS = /\b(refund|return|replac|warrant|coupon)/i;
// `30 days`, `30-day`, `3 business days`, `12 months`, `INR 2,000`, `₹500`.
const QUANTITY =
  /\b(\d[\d,]*)[\s-]*(?:calendar\s+|business\s+|working\s+)?(day|month)s?\b|(?:\bINR|₹)\s?(\d[\d,]*)/gi;

/** Every `<n> days`, `<n> months` and `INR <n>` in a text, normalised. */
export function quantities(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(QUANTITY)) {
    const [, n, unit, rupees] = m;
    if (rupees !== undefined) out.push(`INR ${rupees.replace(/,/g, '')}`);
    else if (n !== undefined && unit !== undefined)
      out.push(`${n.replace(/,/g, '')} ${unit.toLowerCase()}s`);
  }
  return out;
}

const docOf = (id: string): string => id.split('#')[0] ?? id;

/**
 * Issues with a draft, in a fixed order; none means it passes. `citedText` maps each cited id
 * that exists to its text (a document id to all its chunks).
 */
export function checkDraft(
  input: DraftToCheck,
  citedText: ReadonlyMap<string, string>,
): DraftIssue[] {
  const issues: DraftIssue[] = [];
  const retrieved = new Set(input.retrieved);
  const retrievedDocs = new Set(input.retrieved.map(docOf));
  for (const c of new Set(input.citations)) {
    const ok = c.includes('#') ? retrieved.has(c) : retrievedDocs.has(c);
    if (!ok) issues.push({ code: 'citation_not_retrieved', detail: c });
  }
  const said = quantities(input.draft);
  if (input.citations.length === 0 && (POLICY_WORDS.test(input.draft) || said.length > 0))
    issues.push({
      code: 'uncited_policy_claim',
      detail: 'the draft states policy and cites nothing',
    });
  const grounded = new Set(input.citations.flatMap((c) => quantities(citedText.get(c) ?? '')));
  for (const q of new Set(said))
    if (!grounded.has(q)) issues.push({ code: 'ungrounded_number', detail: q });
  const leaks = findPiiLeaks(input.draft);
  if (leaks.length > 0) issues.push({ code: 'pii_leak', detail: leaks.join(', ') });
  return issues;
}
