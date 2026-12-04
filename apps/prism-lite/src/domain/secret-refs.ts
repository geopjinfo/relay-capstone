/** What a masked reference keeps: the shape, never the name. */
export const MASKED_REF = '{"$secret":"[Redacted]"}';

// A `{"$secret": "<name>"}` object as JSON text, wherever a template copied it into a message.
const SECRET_REF = /\{\s*"\$secret"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}/g;

/**
 * Masks Relay secret references in captured text (REQ-419). An `ai` node never resolves a
 * reference (only http_request headers and body do, REQ-223), so one reaches a prompt only as
 * data a template copied, and its name still says which credential the workflow holds.
 */
export function maskSecretRefs(text: string): string {
  return text.replace(SECRET_REF, MASKED_REF);
}
