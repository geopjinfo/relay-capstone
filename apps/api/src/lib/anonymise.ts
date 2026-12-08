/**
 * Sample anonymisation for workspace templates (REQ-345). Every string leaf becomes a typed
 * placeholder, so a template shares the sample's shape and never its data. Keys stay: the
 * definition's templates read them. Numbers and booleans stay, since branches compare them, and
 * so does a string the definition itself spells out (a condition's value, say), which is the
 * workflow's own text rather than anyone's data.
 */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const URL_LIKE = /^https?:\/\//i;

/** Placeholders keep these shapes, so a format check in the definition still passes. */
function placeholderFor(value: string, n: number): string {
  if (value === '') return '';
  if (EMAIL.test(value)) return `user${String(n)}@example.com`;
  if (DATE_TIME.test(value)) return '2026-01-01T00:00:00Z';
  if (DATE.test(value)) return '2026-01-01';
  if (URL_LIKE.test(value)) return `https://example.com/${String(n)}`;
  return `text ${String(n)}`;
}

const escapeToken = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1');

export interface Anonymised {
  readonly value: unknown;
  /** JSON pointers of the strings replaced, in walk order. */
  readonly pointers: readonly string[];
}

/** Every string leaf in `value`, such as a definition's literals. */
export function stringsIn(value: unknown): Set<string> {
  const found = new Set<string>();
  const stack: unknown[] = [value];
  for (let at = stack.pop(); at !== undefined || stack.length > 0; at = stack.pop()) {
    if (typeof at === 'string') found.add(at);
    else if (typeof at === 'object' && at !== null) {
      const children: unknown[] = Object.values(at);
      stack.push(...children);
    }
  }
  return found;
}

/**
 * A copy of `value` with every string leaf replaced, except those in `keep`. Depth past
 * `maxDepth` throws, so a hostile sample fails closed instead of overflowing.
 */
export function anonymise(
  value: unknown,
  keep: ReadonlySet<string> = new Set(),
  maxDepth = 64,
): Anonymised {
  const pointers: string[] = [];
  // The same original string maps to the same placeholder, so equal values still compare equal.
  const seen = new Map<string, string>();
  const walk = (at: unknown, path: string, depth: number): unknown => {
    if (depth > maxDepth) throw new Error(`sample nests deeper than ${String(maxDepth)} levels`);
    if (typeof at === 'string') {
      if (keep.has(at)) return at;
      let out = seen.get(at);
      if (out === undefined) {
        out = placeholderFor(at, seen.size + 1);
        seen.set(at, out);
      }
      if (out !== at) pointers.push(path);
      return out;
    }
    if (Array.isArray(at)) return at.map((v, i) => walk(v, `${path}/${String(i)}`, depth + 1));
    if (typeof at === 'object' && at !== null) {
      return Object.fromEntries(
        Object.entries(at).map(([k, v]) => [k, walk(v, `${path}/${escapeToken(k)}`, depth + 1)]),
      );
    }
    return at;
  };
  return { value: walk(value, '', 0), pointers };
}
