import type { Order } from './dataset.js';
import { findPiiLeaks } from './pii.js';

/**
 * A return rule. `return_window`: a null category applies to any item, a null window means the
 * category can't be returned. `final_sale`: items marked final sale can't be returned.
 */
export interface ReturnRule {
  readonly rule_id: string;
  readonly kind: 'return_window' | 'final_sale';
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
  const windows = rules.filter((r) => r.kind === 'return_window');
  return windows.find((r) => r.category === category) ?? windows.find((r) => r.category === null);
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
  const finalSaleDoc = rules.find((r) => r.kind === 'final_sale')?.doc_id ?? fallbackDoc;
  const delivered = order.delivered_at;
  const days = delivered === null ? null : dayNumber(opened) - dayNumber(delivered);
  const items: ItemWindow[] = order.items.map((item) => {
    const rule = ruleFor(item.category, rules);
    const doc_id = rule?.doc_id ?? fallbackDoc;
    const base = { sku: item.sku, category: item.category, doc_id };
    const windowDays = rule?.window_days ?? null;
    if (item.final_sale)
      return {
        ...base,
        doc_id: finalSaleDoc,
        eligible: false,
        reason: 'final_sale',
        window_days: null,
        last_day: null,
      };
    if (windowDays === null)
      return {
        ...base,
        eligible: false,
        reason: 'not_returnable',
        window_days: null,
        last_day: null,
      };
    // A ticket opened before the recorded delivery is about an order that hadn't arrived yet.
    if (delivered === null || days === null || days < 0)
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
  // The order-level answer is its first ineligible item's (in item order), or the first item's
  // when all pass.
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
  | 'unknown_citation'
  | 'citation_not_retrieved'
  | 'uncited_policy_claim'
  | 'ungrounded_number'
  | 'pii_leak';

export interface DraftIssue {
  readonly code: DraftIssueCode;
  readonly detail: string;
}

// Words that promise something the policy governs. "Return" in its everyday senses ("in return
// for", "returning customer", "returning to us") is taken out before the test.
const POLICY_WORDS =
  /\b(refund\w*|replac(?:e|ed|es|ing|ement|ements)|warrant(?:y|ies)|coupons?|return(?:s|ed|ing|able)?)\b/i;
const EVERYDAY_RETURN = /\bin return for\b|\breturning (?:customer|to)\b/gi;

// A number starts only where a number starts, so a long run of digits and commas is read once.
const NUM = String.raw`(?<![\d.,])(\d+(?:,\d+)*(?:\.\d+)?)`;
// `30 days`, `30-day`, `3 business days`, `12 months`; calendar days are plain days.
const PERIOD = new RegExp(
  String.raw`${NUM}[\s-]*(calendar[\s-]+|business[\s-]+|working[\s-]+)?(day|month)s?\b`,
  'gi',
);
// `INR 2,000`, `₹500`, `Rs. 500`, `500 INR`, `500 rupees`.
// The prefix anchors the start itself, so `Rs.5000` reads even though a dot precedes the digits.
const MONEY = new RegExp(
  String.raw`(?:\bINR|₹|\bRs\.?|\brupees?)\s*(\d+(?:,\d+)*(?:\.\d+)?)|${NUM}\s*(?:INR\b|rupees?\b)`,
  'gi',
);

// `5,000.00` and `5000` are the same amount.
const plain = (n: string): string => n.replace(/,/g, '').replace(/\.0+$/, '');

/**
 * Every period and rupee amount in a text, normalised: `30 days`, `5 business days`,
 * `12 months`, `INR 2000`. Numbers written in words aren't read (D-615).
 */
export function quantities(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(PERIOD)) {
    const [, n = '', qualifier = '', unit = ''] = m;
    const business = /^(business|working)/i.test(qualifier);
    out.push(`${plain(n)} ${business ? 'business ' : ''}${unit.toLowerCase()}s`);
  }
  for (const m of text.matchAll(MONEY)) out.push(`INR ${plain(m[1] ?? m[2] ?? '')}`);
  return out;
}

const docOf = (id: string): string => id.split('#')[0] ?? id;

/**
 * Issues with a draft, in a fixed order; none means it passes. `chunks` holds the text of every
 * cited or retrieved chunk id that exists. A chunk citation must exist and have been retrieved;
 * a document citation needs a retrieved chunk of that document, and is grounded only by those.
 */
export function checkDraft(input: DraftToCheck, chunks: ReadonlyMap<string, string>): DraftIssue[] {
  const issues: DraftIssue[] = [];
  const retrieved = input.retrieved.filter((id) => chunks.has(id));
  const grounding: string[] = [];
  for (const c of new Set(input.citations)) {
    if (c.includes('#')) {
      if (!chunks.has(c)) issues.push({ code: 'unknown_citation', detail: c });
      else if (!retrieved.includes(c)) issues.push({ code: 'citation_not_retrieved', detail: c });
      else grounding.push(c);
      continue;
    }
    const fromDoc = retrieved.filter((id) => docOf(id) === c);
    if (fromDoc.length === 0) issues.push({ code: 'citation_not_retrieved', detail: c });
    grounding.push(...fromDoc);
  }
  const said = quantities(input.draft);
  if (
    input.citations.length === 0 &&
    (POLICY_WORDS.test(input.draft.replace(EVERYDAY_RETURN, ' ')) || said.length > 0)
  )
    issues.push({
      code: 'uncited_policy_claim',
      detail: 'the draft states policy and cites nothing',
    });
  const grounded = new Set(grounding.flatMap((id) => quantities(chunks.get(id) ?? '')));
  for (const q of new Set(said))
    if (!grounded.has(q)) issues.push({ code: 'ungrounded_number', detail: q });
  const leaks = findPiiLeaks(input.draft);
  if (leaks.length > 0) issues.push({ code: 'pii_leak', detail: leaks.join(', ') });
  return issues;
}
