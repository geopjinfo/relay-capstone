/** What a masked reference keeps: the shape, never the name. */
export const MASKED_REF = '{"$secret":"[Redacted]"}';

// A `{"$secret": "<name>"}` object as JSON text, wherever a template copied it into a message.
const SECRET_REF = /\{\s*"\$secret"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}/g;
// The same object serialised again inside a JSON string (`{\"$secret\":\"name\"}`), as a model
// answer or a repair turn quotes it; one backslash run escapes every quote alike.
// Pretty-printed inside a string, its whitespace is the escapes \n, \r and \t.
const WS = String.raw`(?:\s|\\+[nrt])*`;
const ESCAPED_REF = new RegExp(
  String.raw`\{${WS}(\\+)"\$secret\1"${WS}:${WS}\1"[^"\\]*\1"${WS}\}`,
  'g',
);

// Postgres jsonb refuses NUL and unpaired surrogates, and its error quotes the text around them.
const UNPAIRED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Masks Relay secret references in captured text (REQ-419). An `ai` node never resolves a
 * reference (only http_request headers and body do, REQ-223), so one reaches a prompt only as
 * data a template copied, and its name still says which credential the workflow holds.
 */
export function maskSecretRefs(text: string): string {
  return text
    .replace(SECRET_REF, MASKED_REF)
    .replace(ESCAPED_REF, (_m, s: string) => `{${s}"$secret${s}":${s}"[Redacted]${s}"}`);
}

/** Text as capture stores it: references masked, and characters jsonb can't hold replaced. */
export function captureText(text: string): string {
  return maskSecretRefs(text.replaceAll('\u0000', '\uFFFD').replace(UNPAIRED, '\uFFFD'));
}
