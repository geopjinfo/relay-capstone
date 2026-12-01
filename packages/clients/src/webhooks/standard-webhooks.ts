import { createHmac } from 'node:crypto';

/**
 * Standard Webhooks signing (standardwebhooks.com), shared by the api's inbound check (REQ-224)
 * and the worker's outbound sender (REQ-237). The signed content is
 * `${webhook-id}.${webhook-timestamp}.${raw body}`, HMAC-SHA256, sent as `v1,<base64>`. A secret
 * is `whsec_` and the base64 of the key bytes.
 */

const SECRET_PREFIX = 'whsec_';

/** The key bytes of a `whsec_` secret; null when it isn't one (24 to 64 bytes, per the spec). */
export function signingKey(secret: string): Buffer | null {
  if (!secret.startsWith(SECRET_PREFIX)) return null;
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const key = Buffer.from(encoded, 'base64');
  return key.length >= 24 && key.length <= 64 ? key : null;
}

/** The base64 HMAC of one message; `v1,` and this make a `webhook-signature` entry. */
export function sign(key: Buffer, id: string, timestamp: string, rawBody: string): string {
  return createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
}

/** The three headers a signed delivery carries. */
export function signedHeaders(
  key: Buffer,
  id: string,
  timestampSeconds: number,
  rawBody: string,
): { 'webhook-id': string; 'webhook-timestamp': string; 'webhook-signature': string } {
  const timestamp = String(Math.floor(timestampSeconds));
  return {
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${sign(key, id, timestamp, rawBody)}`,
  };
}
