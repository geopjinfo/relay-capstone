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
