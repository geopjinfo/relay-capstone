import { VENDOR_SCHEMES } from './vendor-signatures.js';

/**
 * The prefixes of trigger keys Relay derives itself (REQ-469, REQ-224, REQ-468): a vendor's
 * delivery or event id, a Standard Webhooks `webhook-id`, an inbound email's message id. A caller's
 * own Idempotency-Key may not start with one, or it could claim a key a real delivery will use
 * later and have that delivery replay into its run whatever the body.
 */
export const DERIVED_KEY_PREFIXES: readonly string[] = [
  ...VENDOR_SCHEMES.map((v) => `${v}:`),
  'webhook-id:',
  'email:',
];

/** The reserved prefix a key starts with, or null. Case-sensitive, as the claim's lookup is. */
export function derivedKeyPrefix(key: string): string | null {
  return DERIVED_KEY_PREFIXES.find((p) => key.startsWith(p)) ?? null;
}
