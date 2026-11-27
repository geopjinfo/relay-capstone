/** The placeholder in logs and API responses alike (SAD 13.1, REQ-021). */
export const REDACTED = '[Redacted]';

// Header names whose values are credentials; matched case-insensitively.
const SECRET_HEADER =
  /^(authorization|proxy-authorization|cookie|x-relay-secret|x-api-key|api-key)$/i;

/**
 * steps.resolved_input with credential headers replaced, so the trace never stores a secret
 * (SAD section 7). Only the stored copy is redacted; the executor sends the real values.
 */
export function redactInput(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const headers = input['headers'];
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers))
    return { ...input };
  const safe: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    safe[name] = SECRET_HEADER.test(name) ? REDACTED : value;
  }
  return { ...input, headers: safe };
}
