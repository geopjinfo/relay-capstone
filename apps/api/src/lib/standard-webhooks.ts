import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Standard Webhooks verification (REQ-224, D-312; standardwebhooks.com). The sender signs
 * `${webhook-id}.${webhook-timestamp}.${raw body}` with HMAC-SHA256 and sends
 * `webhook-signature: v1,<base64>`, several space-separated when it is rotating. A secret is
 * `whsec_` and the base64 of the key bytes.
 */

/** How far a timestamp may be from now either way, in seconds, as the spec recommends. */
export const TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

export interface SignedRequest {
  readonly id: string | undefined;
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
  /** The body exactly as received; a re-serialised body would not match. */
  readonly rawBody: string;
}

export type SignatureCheck =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly reason: 'missing' | 'stale' | 'mismatch' | 'bad_secret' };

// Visible ASCII; ids are opaque, but they end up as a trigger key, which has the same rule.
const ID_SHAPE = /^[\x21-\x7e]{1,200}$/;
const TIMESTAMP_SHAPE = /^\d{1,12}$/;
const SECRET_PREFIX = 'whsec_';

/** The key bytes of a `whsec_` secret; null when it isn't one (24 to 64 bytes, per the spec). */
export function signingKey(secret: string): Buffer | null {
  if (!secret.startsWith(SECRET_PREFIX)) return null;
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const key = Buffer.from(encoded, 'base64');
  return key.length >= 24 && key.length <= 64 ? key : null;
}

export function sign(key: Buffer, id: string, timestamp: string, rawBody: string): string {
  return createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
}

/**
 * Whether any `v1` signature in the header matches any key. Each comparison is constant time;
 * which key matched is not reported, so an answer says nothing about rotation state.
 */
export function verifySignature(
  req: SignedRequest,
  secrets: readonly string[],
  nowSeconds: number,
): SignatureCheck {
  const { id, timestamp, signature } = req;
  if (id === undefined || timestamp === undefined || signature === undefined)
    return { ok: false, reason: 'missing' };
  if (!ID_SHAPE.test(id) || !TIMESTAMP_SHAPE.test(timestamp))
    return { ok: false, reason: 'mismatch' };
  if (Math.abs(nowSeconds - Number(timestamp)) > TIMESTAMP_TOLERANCE_SECONDS)
    return { ok: false, reason: 'stale' };
  const keys = secrets.map(signingKey);
  const usable = keys.filter((k): k is Buffer => k !== null);
  if (usable.length === 0) return { ok: false, reason: 'bad_secret' };
  const sent = signature
    .split(' ')
    .flatMap((part) => (part.startsWith('v1,') ? [Buffer.from(part.slice(3), 'base64')] : []));
  let matched = false;
  for (const key of usable) {
    const expected = Buffer.from(sign(key, id, timestamp, req.rawBody), 'base64');
    for (const s of sent)
      if (s.length === expected.length && timingSafeEqual(s, expected)) matched = true;
  }
  return matched ? { ok: true, id } : { ok: false, reason: 'mismatch' };
}
