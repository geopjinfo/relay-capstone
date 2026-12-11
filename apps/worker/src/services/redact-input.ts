import { CREDENTIAL_HEADER } from '@relay/contract';
import { isConnectionRef, isJsonObject } from '@relay/engine';
import { REDACTED } from '../observability/logger.js';

export { REDACTED };

/**
 * steps.resolved_input with credential headers replaced, so the trace never stores a secret
 * (SAD section 7). Only the stored copy is redacted; the executor sends the real values. The
 * header list is the contract's, the same one the api redacts on read (D-132).
 */
export function redactInput(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const headers = redactHeaders(input['headers']);
  // A call_operation's spec `header` params (REQ-494).
  const header = redactHeaders(input['header']);
  const tools = redactTools(input['tools']);
  // A call_operation's `auth`: a connection reference names no secret and stays, so the trace
  // shows which connection was used; any other value is masked, whatever its header is called.
  const auth = isJsonObject(input['auth'])
    ? Object.fromEntries(
        Object.entries(input['auth']).map(([name, v]) => [name, isConnectionRef(v) ? v : REDACTED]),
      )
    : undefined;
  return {
    ...input,
    ...(headers === undefined ? {} : { headers }),
    ...(header === undefined ? {} : { header }),
    ...(tools === undefined ? {} : { tools }),
    ...(auth === undefined ? {} : { auth }),
  };
}

function redactHeaders(headers: unknown): Record<string, unknown> | undefined {
  if (!isJsonObject(headers)) return undefined;
  const safe: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    safe[name] = CREDENTIAL_HEADER.test(name) ? REDACTED : value;
  }
  return safe;
}

/** An agent turn's input carries every tool's literal headers, so they are masked the same way (REQ-286). */
function redactTools(tools: unknown): Record<string, unknown> | undefined {
  if (!isJsonObject(tools)) return undefined;
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => {
      if (!isJsonObject(tool) || !isJsonObject(tool['request'])) return [name, tool];
      const headers = redactHeaders(tool['request']['headers']);
      return headers === undefined
        ? [name, tool]
        : [name, { ...tool, request: { ...tool['request'], headers } }];
    }),
  );
}
