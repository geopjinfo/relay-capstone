import { CREDENTIAL_HEADER } from '@relay/contract';
import { REDACTED } from '../observability/logger.js';

export { REDACTED };

/**
 * steps.resolved_input with credential headers replaced, so the trace never stores a secret
 * (SAD section 7). Only the stored copy is redacted; the executor sends the real values. The
 * header list is the contract's, the same one the api redacts on read (D-132).
 */
export function redactInput(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input };
  // http_request's `headers`, and a call_operation's spec `header` params (REQ-494).
  for (const group of ['headers', 'header']) {
    const headers = input[group];
    if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) continue;
    const safe: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(headers)) {
      safe[name] = CREDENTIAL_HEADER.test(name) ? REDACTED : value;
    }
    out[group] = safe;
  }
  // A call_operation's `auth` holds only opened credentials, whatever their header is called.
  const auth = input['auth'];
  if (typeof auth === 'object' && auth !== null && !Array.isArray(auth)) {
    out['auth'] = Object.fromEntries(Object.keys(auth).map((name) => [name, REDACTED]));
  }
  return out;
}
