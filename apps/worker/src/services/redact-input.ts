import { CREDENTIAL_HEADER } from '@relay/contract';
import { isSecretRef } from '@relay/engine';
import { REDACTED } from '../observability/logger.js';

export { REDACTED };

/**
 * steps.resolved_input with credential headers replaced, so the trace never stores a secret
 * (SAD section 7). Only the stored copy is redacted; the executor sends the real values. The
 * header list is the contract's, the same one the api redacts on read (D-132).
 */
export function redactInput(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const headers = input['headers'];
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers))
    return { ...input };
  const safe: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    // A `{"$secret": "NAME"}` reference holds no value, so the trace shows which secret ran.
    safe[name] = CREDENTIAL_HEADER.test(name) && !isSecretRef(value) ? REDACTED : value;
  }
  return { ...input, headers: safe };
}
