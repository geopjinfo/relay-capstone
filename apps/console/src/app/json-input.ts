/** What a JSON input box holds: an object to send, or why it can't be sent. */
export type JsonInput =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * A trigger or re-run input as typed (REQ-251). The api takes only a JSON object, so anything
 * else is refused here, with the parser's reason, before a request is sent.
 */
export function parseJsonObject(text: string): JsonInput {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return { ok: false, message: `Not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!isObject(value)) return { ok: false, message: 'The input must be a JSON object, like {}.' };
  return { ok: true, value };
}
