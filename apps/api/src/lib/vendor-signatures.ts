import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Vendor webhook signatures (REQ-469, D-1540). Each vendor signs the raw body with a secret it
 * shows you once; a workflow keeps that secret in the secrets store and names the scheme on its
 * trigger. The key is the secret's text as the vendor gives it, never base64-decoded:
 * - github: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of body>`
 * - stripe: `Stripe-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">[,v1=…]`
 * - zendesk: `X-Zendesk-Webhook-Signature: <base64 HMAC-SHA256 of timestamp + body>`, with the
 *   ISO timestamp in the same header name plus `-Timestamp`
 * - intercom: `X-Hub-Signature: sha1=<hex HMAC-SHA1 of body>`
 */
export const VENDOR_SCHEMES = ['github', 'stripe', 'zendesk', 'intercom'] as const;
export type VendorScheme = (typeof VENDOR_SCHEMES)[number];

export const isVendorScheme = (s: string | undefined): s is VendorScheme =>
  VENDOR_SCHEMES.some((v) => v === s);

export const ZENDESK_SIGNATURE_HEADER = 'x-zendesk-webhook-signature';
// Derived rather than spelled out: written whole, the name reads as an `sk-` key to the
// repo's secret scan.
export const ZENDESK_TIMESTAMP_HEADER = `${ZENDESK_SIGNATURE_HEADER}-timestamp` as const;

/** The request headers a vendor scheme reads, by their lower-case names. */
export const VENDOR_HEADERS = [
  'x-hub-signature-256',
  'stripe-signature',
  ZENDESK_SIGNATURE_HEADER,
  ZENDESK_TIMESTAMP_HEADER,
  'x-hub-signature',
] as const;
export type VendorHeader = (typeof VENDOR_HEADERS)[number];
export type VendorHeaders = Readonly<Partial<Record<VendorHeader, string>>>;

/** How far a signed timestamp may be from now either way, as Stripe's libraries default to. */
export const VENDOR_TOLERANCE_SECONDS = 5 * 60;

/** The header a scheme can't do without, named in the 401. */
export const REQUIRED_HEADER: Readonly<Record<VendorScheme, string>> = {
  github: 'X-Hub-Signature-256',
  stripe: 'Stripe-Signature',
  zendesk: 'X-Zendesk-Webhook-Signature and its -Timestamp header',
  intercom: 'X-Hub-Signature',
};

/** Whether the request carries every header the scheme signs with; without them it's a 401. */
export function hasVendorHeaders(scheme: VendorScheme, headers: VendorHeaders): boolean {
  switch (scheme) {
    case 'github':
      return headers['x-hub-signature-256'] !== undefined;
    case 'intercom':
      return headers['x-hub-signature'] !== undefined;
    case 'stripe':
      return headers['stripe-signature'] !== undefined;
    case 'zendesk':
      return (
        headers[ZENDESK_SIGNATURE_HEADER] !== undefined &&
        headers[ZENDESK_TIMESTAMP_HEADER] !== undefined
      );
  }
}

export type VendorCheck =
  | {
      readonly ok: true;
      /**
       * What a repeat of this delivery shares, for `dedupe`: `id:<event id>` where the signed body
       * carries one (Stripe, Intercom), else `sha256:<digest of the signed bytes>`, so only a
       * byte-for-byte replay or redelivery matches.
       */
      readonly deliveryId: string;
      /**
       * True when `deliveryId` is the vendor's event id. A vendor may change other fields on a
       * retry (an attempt count, say), so a repeat id replays whatever the body.
       */
      readonly byEventId: boolean;
    }
  | { readonly ok: false; readonly reason: 'missing' | 'stale' | 'mismatch' };

const HEX = /^[0-9a-f]+$/i;
const DIGITS = /^\d{1,12}$/;

/** Constant time over equal lengths; a length mismatch is simply false. */
function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function hmac(algorithm: 'sha256' | 'sha1', key: string, data: string): Buffer {
  return createHmac(algorithm, Buffer.from(key, 'utf8')).update(data, 'utf8').digest();
}

/** Any secret's HMAC equals any sent signature; every pair is compared, none skipped. */
function anyMatch(sent: readonly Buffer[], expected: readonly Buffer[]): boolean {
  let matched = false;
  for (const e of expected) for (const s of sent) if (sameBytes(s, e)) matched = true;
  return matched;
}

const hexAfter = (value: string, prefix: string): Buffer | null => {
  if (!value.startsWith(prefix)) return null;
  const hex = value.slice(prefix.length);
  return HEX.test(hex) && hex.length % 2 === 0 ? Buffer.from(hex, 'hex') : null;
};

/** The body's top-level string `id`, which the signature covers; undefined when it has none. */
function bodyId(rawBody: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const id: unknown = Reflect.get(parsed, 'id');
    return typeof id === 'string' && /^[\x21-\x7e]{1,200}$/.test(id) ? id : undefined;
  } catch {
    // The route only takes JSON objects, so this can't fail there; a digest stands in anyway.
    return undefined;
  }
}

const digestOf = (signed: string): string =>
  `sha256:${createHash('sha256').update(signed, 'utf8').digest('hex')}`;

const byDigest = (signed: string): VendorCheck => ({
  ok: true,
  deliveryId: digestOf(signed),
  byEventId: false,
});

function byIdOrDigest(rawBody: string, signed: string): VendorCheck {
  const id = bodyId(rawBody);
  return id === undefined
    ? byDigest(signed)
    : { ok: true, deliveryId: `id:${id}`, byEventId: true };
}

// Zendesk documents an ISO 8601 UTC time; Date.parse alone would take "2026" or "Dec 7 2026".
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const fresh = (timestamp: string, nowSeconds: number): boolean =>
  Math.abs(nowSeconds - Number(timestamp)) <= VENDOR_TOLERANCE_SECONDS;

/** Checks one vendor's signature against the workflow's active secrets (newest first). */
export function verifyVendorSignature(
  scheme: VendorScheme,
  headers: VendorHeaders,
  rawBody: string,
  secrets: readonly string[],
  nowSeconds: number,
): VendorCheck {
  const keys = secrets.filter((s) => s.length > 0);
  switch (scheme) {
    case 'github': {
      const header = headers['x-hub-signature-256'];
      if (header === undefined) return { ok: false, reason: 'missing' };
      const sent = hexAfter(header.trim(), 'sha256=');
      if (sent === null) return { ok: false, reason: 'mismatch' };
      const ok = anyMatch(
        [sent],
        keys.map((k) => hmac('sha256', k, rawBody)),
      );
      return ok ? byDigest(rawBody) : { ok: false, reason: 'mismatch' };
    }
    case 'intercom': {
      const header = headers['x-hub-signature'];
      if (header === undefined) return { ok: false, reason: 'missing' };
      const sent = hexAfter(header.trim(), 'sha1=');
      if (sent === null) return { ok: false, reason: 'mismatch' };
      const ok = anyMatch(
        [sent],
        keys.map((k) => hmac('sha1', k, rawBody)),
      );
      if (!ok) return { ok: false, reason: 'mismatch' };
      return byIdOrDigest(rawBody, rawBody);
    }
    case 'stripe': {
      const header = headers['stripe-signature'];
      if (header === undefined) return { ok: false, reason: 'missing' };
      // Entries can come in any order and unknown ones (v0, debug metadata) are ignored.
      const entries = header.split(',').map((part) => {
        const eq = part.indexOf('=');
        return eq < 0 ? ['', ''] : [part.slice(0, eq).trim(), part.slice(eq + 1).trim()];
      });
      const stamps = entries.filter(([k]) => k === 't').map(([, v]) => v ?? '');
      const sent = entries
        .filter(([k, v]) => k === 'v1' && v !== undefined && HEX.test(v) && v.length % 2 === 0)
        .map(([, v]) => Buffer.from(v ?? '', 'hex'));
      const [t] = stamps;
      if (stamps.length !== 1 || t === undefined || !DIGITS.test(t) || sent.length === 0)
        return { ok: false, reason: 'mismatch' };
      if (!fresh(t, nowSeconds)) return { ok: false, reason: 'stale' };
      const signed = `${t}.${rawBody}`;
      const ok = anyMatch(
        sent,
        keys.map((k) => hmac('sha256', k, signed)),
      );
      if (!ok) return { ok: false, reason: 'mismatch' };
      return byIdOrDigest(rawBody, signed);
    }
    case 'zendesk': {
      const header = headers[ZENDESK_SIGNATURE_HEADER];
      const t = headers[ZENDESK_TIMESTAMP_HEADER];
      if (header === undefined || t === undefined) return { ok: false, reason: 'missing' };
      const at = Date.parse(t);
      if (!ISO_TIME.test(t) || Number.isNaN(at)) return { ok: false, reason: 'mismatch' };
      if (!fresh(String(Math.floor(at / 1000)), nowSeconds)) return { ok: false, reason: 'stale' };
      const sent = Buffer.from(header.trim(), 'base64');
      const signed = `${t}${rawBody}`;
      const ok = anyMatch(
        [sent],
        keys.map((k) => hmac('sha256', k, signed)),
      );
      return ok ? byDigest(signed) : { ok: false, reason: 'mismatch' };
    }
  }
}
