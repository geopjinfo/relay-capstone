import type { RunnableType } from '../catalog/catalog.js';
import type { ValueEncoder } from './resolve.js';

const AUTHORITY = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/;

// encodeURIComponent throws URIError on a lone surrogate, which valid JSON can carry; that fails the template instead.
// `.` and `..` survive encodeURIComponent, and URL parsing treats `%2e` as a dot too, so as a whole
// segment they would remove a path segment; they fail the template instead.
function encodeSegment(text: string): string | undefined {
  if (text === '.' || text === '..') return undefined;
  try {
    return encodeURIComponent(text);
  } catch (err) {
    if (err instanceof URIError) return undefined;
    throw err;
  }
}

// A value placed after the authority (path, query, fragment) is encoded, so `/`, `?`, `&` or `#`
// from a payload can't reshape the URL. A value that starts at or before the end of the authority
// (scheme, userinfo, host, port, or the first character of the path) is the author's and stays raw.
const encodeAfterAuthority: ValueEncoder = (text, before) => {
  const authority = AUTHORITY.exec(before);
  const pastAuthority = authority !== null && before.length > authority[0].length;
  return pastAuthority ? encodeSegment(text) : text;
};

// Encodes the substituted text only; a literal order_id in the definition is the author's.
const encodeAlways: ValueEncoder = (text) => encodeSegment(text);

const ENCODERS: Readonly<
  Partial<Record<RunnableType, Readonly<Partial<Record<string, ValueEncoder>>>>>
> = {
  http_request: { url: encodeAfterAuthority },
  // order_id becomes one path segment: /orders/{order_id}/refund.
  order_action: { order_id: encodeAlways },
};

/** Per node type, the params whose substituted values land in a URL (D-059). */
export function urlEncodersFor(
  type: RunnableType,
): Readonly<Partial<Record<string, ValueEncoder>>> {
  return ENCODERS[type] ?? {};
}
