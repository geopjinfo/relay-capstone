import { createHash } from 'node:crypto';

/** JSON with object keys sorted at every depth, so two bodies that mean the same hash the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 of the canonical JSON: what a trigger Idempotency-Key remembers of its body (REQ-229). */
export function requestDigest(value: unknown): Buffer {
  return createHash('sha256').update(canonicalJson(value)).digest();
}

// No canonical JSON starts with "relay:", so a tenant request never hashes as any body does.
const TENANT_DOMAIN = 'relay:trigger-tenant:v1\n';

/**
 * A trigger body's Idempotency-Key digest to store, then any older forms to still accept (REQ-229,
 * REQ-384). A tenant key's request carries its tenant behind a separator (D-2902); the unprefixed
 * form it had before is only read, and only for a claim whose run is that tenant's.
 */
export function triggerDigests(
  input: unknown,
  tenant: string | null,
): readonly [Buffer] | readonly [Buffer, Buffer] {
  if (tenant === null) return [requestDigest(input)];
  const body = canonicalJson({ input, tenant });
  return [
    createHash('sha256').update(TENANT_DOMAIN).update(body).digest(),
    createHash('sha256').update(body).digest(),
  ];
}
