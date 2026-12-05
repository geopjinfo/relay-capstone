/**
 * `{{...}}` references in a param string, read the way the engine's `templateReferences` reads
 * them (`packages/engine/src/templates/resolve.ts`), so a chip never calls legal what publish or
 * the resolver would refuse (D-008: path lookup only, no expressions).
 */

const TEMPLATE = /\{\{(.*?)\}\}/gs;
const PATH = /^[^\s.{}[\]]+(\.[^\s.{}[\]]+)*$/;
/** One path segment the resolver can address: no spaces, dots, braces or brackets. */
export const SEGMENT = /^[^\s.{}[\]]+$/;

export type TemplateRef =
  | { readonly kind: 'trigger'; readonly path: string; readonly field: readonly string[] }
  | {
      readonly kind: 'node';
      readonly path: string;
      readonly nodeId: string;
      readonly field: readonly string[];
    }
  /** Not a dotted path, or a path outside `trigger.body` and `nodes.<id>.output`: never data. */
  | { readonly kind: 'not_data' };

export type TemplatePart =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'ref';
      readonly raw: string;
      /** Offsets of `raw` in the string, for removing it or placing the caret after it. */
      readonly start: number;
      readonly end: number;
      readonly ref: TemplateRef;
    };

export function readRef(inner: string): TemplateRef {
  const path = inner.trim();
  if (!PATH.test(path)) return { kind: 'not_data' };
  const [root, second, third, ...rest] = path.split('.');
  if (root === 'trigger' && second === 'body') {
    return { kind: 'trigger', path, field: path.split('.').slice(2) };
  }
  if (root === 'nodes' && second !== undefined && third === 'output') {
    return { kind: 'node', path, nodeId: second, field: rest };
  }
  return { kind: 'not_data' };
}

/** A string split into plain text and references, in order; empty text parts are left out. */
export function templateParts(text: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let at = 0;
  for (const match of text.matchAll(TEMPLATE)) {
    const start = match.index;
    if (start > at) parts.push({ kind: 'text', text: text.slice(at, start) });
    const raw = match[0];
    parts.push({
      kind: 'ref',
      raw,
      start,
      end: start + raw.length,
      ref: readRef(match[1] ?? ''),
    });
    at = start + raw.length;
  }
  if (at < text.length) parts.push({ kind: 'text', text: text.slice(at) });
  return parts;
}

/** Whether a string holds any `{{`: the chip row shows only then. */
export const hasTemplate = (text: string): boolean => text.includes('{{');

/** `{{path}}` put in place of the selection, with the caret right after it. */
export function insertRef(
  text: string,
  start: number,
  end: number,
  path: string,
): { text: string; caret: number } {
  const from = Math.max(0, Math.min(start, text.length));
  const to = Math.max(from, Math.min(end, text.length));
  const ref = `{{${path}}}`;
  return { text: text.slice(0, from) + ref + text.slice(to), caret: from + ref.length };
}

/** The string with one reference taken out, found by its offsets. */
export function removeRef(text: string, part: { start: number; end: number; raw: string }): string {
  // The offsets come from an earlier parse; if the text moved since, change nothing.
  if (text.slice(part.start, part.end) !== part.raw) return text;
  return text.slice(0, part.start) + text.slice(part.end);
}

/** `order_id` and `orderId` read as "Order id". */
export function humanize(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words === '' ? key : words.charAt(0).toUpperCase() + words.slice(1);
}
