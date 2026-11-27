import type { NodeType } from '../catalog/catalog.js';
import type { ValueEncoder } from './resolve.js';

const AUTHORITY = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/;

// A value after the authority (path, query, fragment) is encoded, so `/`, `?`, `&` or `#` from a
// payload can't reshape the URL. One that builds the scheme or host is the author's to template.
const encodeAfterAuthority: ValueEncoder = (text, before) => {
  const authority = AUTHORITY.exec(before);
  const pastAuthority = authority !== null && before.length > authority[0].length;
  return pastAuthority ? encodeURIComponent(text) : text;
};

const encodeAlways: ValueEncoder = (text) => encodeURIComponent(text);

const ENCODERS: Readonly<
  Partial<Record<NodeType, Readonly<Partial<Record<string, ValueEncoder>>>>>
> = {
  http_request: { url: encodeAfterAuthority },
  // order_id becomes one path segment: /orders/{order_id}/refund.
  order_action: { order_id: encodeAlways },
};

/** Per node type, the params whose substituted values land in a URL (D-059). */
export function urlEncodersFor(type: NodeType): Readonly<Partial<Record<string, ValueEncoder>>> {
  return ENCODERS[type] ?? {};
}
