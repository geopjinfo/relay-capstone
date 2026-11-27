import { z } from 'zod';

/** RFC 3339 in UTC with a `Z`, milliseconds optional (REQ-081). */
export const Timestamp = z.iso.datetime({ offset: false, local: false });

/** Every duration on the wire is whole milliseconds in a field ending `_ms` (REQ-081). */
export const DurationMs = z.int().nonnegative();

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Any JSON object: params, trigger input, webhook bodies. Only ever data (D-008). Not z.record,
 * which silently drops an own `__proto__` key; that key is rejected instead, as the engine does.
 */
export const JsonObject = z
  .custom<Record<string, unknown>>(isJsonObject, { error: 'must be a JSON object' })
  .refine((v) => !Object.hasOwn(v, '__proto__'), { error: 'must not have a __proto__ key' });

/** The one placeholder for a redacted value, in API responses and logs (SAD 11, REQ-045). */
export const REDACTED = '[Redacted]';

/**
 * Header names whose values are credentials, matched case-insensitively. The api redacts them on
 * every read (D-132). The worker's stored-input redaction keeps its own copy of the same names
 * (apps/worker/src/services/redact-input.ts) until it imports this one; change both together.
 */
export const CREDENTIAL_HEADER =
  /^(authorization|proxy-authorization|cookie|x-relay-secret|x-api-key|api-key)$/i;

/**
 * Publish, approve, reject and cancel take no body. An empty JSON body (what the smoke test
 * sends) and `{}` are both fine; anything else is a 400 (CODING_STANDARDS §7). Fastify hands
 * a route with no body `null`, hence nullish.
 */
export const NoBody = z.strictObject({}).nullish();

/** A digits-only query integer, so `0x10`, `1e2` or ` 5 ` are a 400, not a page size. */
export const QueryInt = z
  .string()
  .regex(/^[0-9]{1,9}$/, 'must be a whole number')
  .transform(Number);
