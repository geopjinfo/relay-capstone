/**
 * The Fields view's model (REQ-360): any JSON value as typed, labelled rows, so a person who
 * doesn't read JSON can still read a step's input and output. Pure and capped; the component
 * renders it as escaped text only.
 */

export type FieldValue =
  | { kind: 'none' }
  | { kind: 'empty' }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'number'; text: string }
  | { kind: 'currency'; text: string; code: string }
  | { kind: 'email'; text: string }
  | { kind: 'date'; text: string; raw: string }
  | { kind: 'datetime'; raw: string }
  | { kind: 'text'; text: string; cut: number }
  | { kind: 'list'; items: FieldValue[]; more: number }
  | { kind: 'group'; fields: Field[]; more: number }
  | { kind: 'too_deep' };

export interface Field {
  /** The key as sent, kept for the Developer view's hover. */
  key: string;
  label: string;
  value: FieldValue;
}

export const FIELD_LIMITS = {
  /** Nested groups and lists shown before "more levels" stands in. */
  depth: 5,
  /** Keys or items per group or list. */
  entries: 50,
  /** Rows in the whole tree, so a wide and deep body can't render thousands of nodes. */
  rows: 500,
  /** Characters of one text value. */
  text: 2000,
  /** Characters of a schema title used as a label. */
  title: 200,
} as const;

const ACRONYMS = new Set([
  'ai',
  'api',
  'csv',
  'crm',
  'faq',
  'gst',
  'html',
  'http',
  'https',
  'id',
  'ids',
  'ip',
  'iso',
  'json',
  'otp',
  'pdf',
  'sku',
  'sla',
  'sms',
  'ui',
  'uri',
  'url',
  'utc',
  'uuid',
  'vat',
  'vip',
]);

const MONEY_WORDS = new Set([
  'amount',
  'balance',
  'charge',
  'cost',
  'due',
  'fee',
  'fees',
  'paid',
  'payment',
  'price',
  'refund',
  'subtotal',
  'tax',
  'total',
]);

const CURRENCY_KEYS = new Set(['currency', 'currency_code']);

const CURRENCIES: ReadonlySet<string> = new Set(Intl.supportedValuesOf('currency'));

// A key suffix is only read as a currency from this short list: many ISO codes are also English
// words (ALL, TRY, TOP), so `total_all` must stay a number. A sibling `currency` field may name any code.
const SUFFIX_CURRENCIES = new Set([
  'aed',
  'aud',
  'brl',
  'cad',
  'chf',
  'cny',
  'dkk',
  'eur',
  'gbp',
  'hkd',
  'inr',
  'jpy',
  'krw',
  'mxn',
  'nok',
  'nzd',
  'sar',
  'sek',
  'sgd',
  'usd',
  'zar',
]);

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
// Full time with seconds and a zone, as the wire and most APIs send it; a bare local time stays text.
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;
const EMAIL = /^[^\s@<>()[\]",;:]+@[^\s@<>()[\]",;:]+\.[^\s@<>()[\]",;:]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Splits camelCase, PascalCase acronyms and `_ - .` separators into lower-case words. */
function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_.-]+/)
    .filter((w) => w !== '')
    .map((w) => w.toLowerCase());
}

/** `customer_email` → "Customer email", `orderId` → "Order ID". */
export function humaniseKey(key: string): string {
  if (key === '') return 'Unnamed field';
  const parts = words(key);
  if (parts.length === 0) return key;
  // A currency suffix after a money word is a code ("Amount USD"), as currencyOf reads it.
  const head = parts.at(-2);
  const code = parts.length - 1;
  const label = parts
    .map((w, i) =>
      ACRONYMS.has(w) ||
      (i === code && SUFFIX_CURRENCIES.has(w) && head !== undefined && MONEY_WORDS.has(head))
        ? w.toUpperCase()
        : w,
    )
    .join(' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function schemaTitle(schema: unknown): string | null {
  if (!isRecord(schema)) return null;
  const title = own(schema, 'title');
  if (typeof title !== 'string') return null;
  const trimmed = title.trim();
  return trimmed === '' ? null : trimmed.slice(0, FIELD_LIMITS.title);
}

function propertySchema(schema: unknown, key: string): unknown {
  if (!isRecord(schema)) return undefined;
  const properties = own(schema, 'properties');
  return isRecord(properties) ? own(properties, key) : undefined;
}

function itemSchema(schema: unknown): unknown {
  return isRecord(schema) ? own(schema, 'items') : undefined;
}

function schemaFormat(schema: unknown): string | null {
  if (!isRecord(schema)) return null;
  const format = own(schema, 'format');
  return typeof format === 'string' ? format : null;
}

function validDate(raw: string): boolean {
  const m = DATE.exec(raw);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  // Date.UTC rolls 30 February over to March, so a round trip catches impossible days.
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/**
 * The currency of a number field, when the key ends in a money word (`refund_amount`, `totalPrice`)
 * and either carries a common ISO 4217 suffix (`amount_usd`) or sits beside a `currency` field.
 * The money word must be last, so `tax_rate`, `payment_id` and `total_items` stay numbers.
 */
function currencyOf(key: string, siblings: Record<string, unknown> | null): string | null {
  const parts = words(key);
  const last = parts.at(-1);
  if (last !== undefined && parts.length > 1 && SUFFIX_CURRENCIES.has(last)) {
    const head = parts.at(-2);
    return head !== undefined && MONEY_WORDS.has(head) ? last.toUpperCase() : null;
  }
  if (last === undefined || !MONEY_WORDS.has(last) || siblings === null) return null;
  for (const [k, v] of Object.entries(siblings)) {
    if (typeof v !== 'string' || !CURRENCY_KEYS.has(words(k).join('_'))) continue;
    const code = v.trim().toUpperCase();
    if (CURRENCIES.has(code)) return code;
  }
  return null;
}

/**
 * Grouped digits when Intl can hold every digit JavaScript writes for the number; otherwise
 * (exponent form, or more than Intl's 20 fraction digits) the number as JavaScript writes it,
 * so nothing is ever rounded.
 */
function exactNumber(value: number, ctx: Context, currency: string | null): string {
  const n = Object.is(value, -0) ? 0 : value;
  const plain = String(n);
  const fraction = plain.split('.')[1]?.length ?? 0;
  if (plain.includes('e') || fraction > 20) {
    return currency === null ? plain : `${currency} ${plain}`;
  }
  return new Intl.NumberFormat(ctx.locale, {
    maximumFractionDigits: 20,
    ...(currency === null ? {} : { style: 'currency', currency }),
  }).format(n);
}

interface Budget {
  rows: number;
}

interface Context {
  locale: string | undefined;
  budget: Budget;
}

function readScalar(
  value: string | number | boolean,
  schema: unknown,
  key: string | null,
  siblings: Record<string, unknown> | null,
  ctx: Context,
): FieldValue {
  if (typeof value === 'boolean') return { kind: 'boolean', value };
  if (typeof value === 'number') {
    const code = key === null ? null : currencyOf(key, siblings);
    if (code !== null) return { kind: 'currency', text: exactNumber(value, ctx, code), code };
    return { kind: 'number', text: exactNumber(value, ctx, null) };
  }
  if (value === '') return { kind: 'empty' };
  const format = schemaFormat(schema);
  // 254 is the longest address SMTP allows; anything longer is text, and so gets the text cap.
  if (value.length <= 254 && (format === 'email' || EMAIL.test(value))) {
    return { kind: 'email', text: value };
  }
  if (validDate(value)) {
    const text = new Intl.DateTimeFormat(ctx.locale, {
      dateStyle: 'medium',
      timeZone: 'UTC',
    }).format(new Date(`${value}T00:00:00Z`));
    return { kind: 'date', text, raw: value };
  }
  if (DATE_TIME.test(value) && !Number.isNaN(new Date(value).getTime())) {
    return { kind: 'datetime', raw: value };
  }
  const cut = Math.max(0, value.length - FIELD_LIMITS.text);
  return { kind: 'text', text: cut > 0 ? value.slice(0, FIELD_LIMITS.text) : value, cut };
}

function readValue(
  value: unknown,
  schema: unknown,
  key: string | null,
  siblings: Record<string, unknown> | null,
  depth: number,
  ctx: Context,
): FieldValue {
  if (value === null || value === undefined) return { kind: 'none' };
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return readScalar(value, schema, key, siblings, ctx);
  }
  if (depth >= FIELD_LIMITS.depth) return { kind: 'too_deep' };
  if (Array.isArray(value)) {
    const items: FieldValue[] = [];
    const inner = itemSchema(schema);
    for (const item of value) {
      if (items.length >= FIELD_LIMITS.entries || ctx.budget.rows <= 0) break;
      ctx.budget.rows -= 1;
      items.push(readValue(item, inner, null, null, depth + 1, ctx));
    }
    return { kind: 'list', items, more: value.length - items.length };
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    const fields: Field[] = [];
    for (const [k, v] of entries) {
      if (fields.length >= FIELD_LIMITS.entries || ctx.budget.rows <= 0) break;
      ctx.budget.rows -= 1;
      const sub = propertySchema(schema, k);
      fields.push({
        key: k,
        label: schemaTitle(sub) ?? humaniseKey(k),
        value: readValue(v, sub, k, value, depth + 1, ctx),
      });
    }
    return { kind: 'group', fields, more: entries.length - fields.length };
  }
  // Parsed JSON holds nothing else (no functions, symbols or bigints), so there is nothing to show.
  return { kind: 'none' };
}

/**
 * Reads a value against an optional JSON Schema, used only for `title` and `format`; the value
 * is never checked against it. `locale` is the browser's when left out.
 */
export function readFields(value: unknown, schema?: unknown, locale?: string): FieldValue {
  return readValue(value, schema, null, null, 0, {
    locale,
    budget: { rows: FIELD_LIMITS.rows },
  });
}
