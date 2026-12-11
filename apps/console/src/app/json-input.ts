/** What a JSON input box holds: an object to send, or why it can't be sent. */
export type JsonInput =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The first value the api would refuse or JSON would change in transit, as a reason. */
function problem(value: unknown, path: string): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return `${path} is too large a number for JSON.`;
    if (Number.isInteger(value) && !Number.isSafeInteger(value))
      return `${path} is an integer too large to keep exactly; send it as a string.`;
    return null;
  }
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const p = problem(item, `${path}[${String(i)}]`);
      if (p !== null) return p;
    }
    return null;
  }
  if (isObject(value)) {
    if (Object.hasOwn(value, '__proto__'))
      return `${path} has a "__proto__" key, which isn't allowed.`;
    for (const [k, item] of Object.entries(value)) {
      const p = problem(item, `${path}.${k}`);
      if (p !== null) return p;
    }
  }
  return null;
}

/**
 * A trigger or re-run input as typed (REQ-251). The api takes only a JSON object without a
 * `__proto__` key, so anything else is refused here with its reason, before a request is sent.
 * Numbers that JSON can't carry exactly (overflow to Infinity, integers past 2^53) are refused
 * too, rather than sent changed.
 */
export function parseJsonObject(text: string): JsonInput {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return { ok: false, message: `Not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!isObject(value)) return { ok: false, message: 'The input must be a JSON object, like {}.' };
  const p = problem(value, 'input');
  return p === null ? { ok: true, value } : { ok: false, message: p };
}

const SPACE = /\s/;
const BARE_END = /[\s,:\]}]/;

/** The index just past the JSON value that starts at `start` (after whitespace); -1 if cut short. */
function skipValue(t: string, start: number): number {
  let i = start;
  while (i < t.length && SPACE.test(t.charAt(i))) i++;
  const c = t.charAt(i);
  if (c === '"') {
    i++;
    while (i < t.length && t.charAt(i) !== '"') i += t.charAt(i) === '\\' ? 2 : 1;
    return i < t.length ? i + 1 : -1;
  }
  if (c === '{' || c === '[') {
    const close = c === '{' ? '}' : ']';
    i++;
    while (i < t.length) {
      while (
        i < t.length &&
        (SPACE.test(t.charAt(i)) || t.charAt(i) === ',' || t.charAt(i) === ':')
      )
        i++;
      if (t.charAt(i) === close) return i + 1;
      if (i >= t.length) return -1;
      i = skipValue(t, i);
      if (i < 0) return -1;
    }
    return -1;
  }
  while (i < t.length && !BARE_END.test(t.charAt(i))) i++;
  return i;
}

/**
 * The source text of a top-level member's value in a JSON object's text, untouched by
 * JSON.parse (REQ-251). Null when the text isn't valid JSON, isn't an object or has no such
 * member. A repeated name gives its last value, as JSON.parse does.
 */
export function rawMember(text: string, name: string): string | null {
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  let i = 0;
  while (SPACE.test(text.charAt(i))) i++;
  if (text.charAt(i) !== '{') return null;
  i++;
  let found: string | null = null;
  while (i < text.length) {
    while (i < text.length && (SPACE.test(text.charAt(i)) || text.charAt(i) === ',')) i++;
    if (text.charAt(i) !== '"') return found;
    const end = skipValue(text, i);
    if (end < 0) return null;
    const key: unknown = JSON.parse(text.slice(i, end));
    i = end;
    while (i < text.length && (SPACE.test(text.charAt(i)) || text.charAt(i) === ':')) i++;
    const valueEnd = skipValue(text, i);
    if (valueEnd < 0) return null;
    if (key === name) found = text.slice(i, valueEnd);
    i = valueEnd;
  }
  return found;
}

/** True when the parsed value holds an integer JSON.parse could not keep exactly. */
export function hasUnsafeInteger(value: unknown): boolean {
  if (typeof value === 'number') return Number.isInteger(value) && !Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.some(hasUnsafeInteger);
  if (isObject(value)) return Object.values(value).some(hasUnsafeInteger);
  return false;
}
