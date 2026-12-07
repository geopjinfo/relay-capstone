/**
 * How a connection's credential becomes a request header (REQ-460). The worker uses it at step
 * time and the api for a connection's live check, so both send exactly the same value.
 */

/** `scheme://host:port` of a request URL, the form allowed origins are stored in (D-1270). */
export function requestOrigin(url: string): string | null {
  const u = URL.parse(url);
  if (u === null || (u.protocol !== 'https:' && u.protocol !== 'http:')) return null;
  const port = u.port === '' ? (u.protocol === 'https:' ? '443' : '80') : u.port;
  return `${u.protocol}//${u.hostname}:${port}`;
}

/** RFC 7617's encoding: the UTF-8 bytes, in base64. */
function base64Utf8(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** What one pinned version opened to; held only for the call, never logged or stored. */
export interface OpenedConnection {
  readonly type: string;
  readonly config: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, string>>;
}

export type RenderedHeader =
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string };

/**
 * The header value a connection gives `header`, or why it can't. Bearer and basic credentials
 * belong in Authorization and an API key in the header its connection names, so a definition
 * can't move a credential into a header a receiver might echo or log. An hmac connection signs
 * the body instead, which the worker hands to the step as its signing key (REQ-465).
 */
export function renderHeader(name: string, header: string, c: OpenedConnection): RenderedHeader {
  const wrong = (want: string): RenderedHeader => ({
    ok: false,
    message: `connection ${name} is a ${c.type} credential for the ${want} header, not ${header}`,
  });
  const missing: RenderedHeader = {
    ok: false,
    message: `connection ${name} is missing a field its type needs`,
  };
  const h = header.toLowerCase();
  switch (c.type) {
    case 'bearer': {
      const token = c.secrets['token'];
      if (h !== 'authorization') return wrong('Authorization');
      return token === undefined ? missing : { ok: true, value: `Bearer ${token}` };
    }
    case 'basic': {
      const user = c.config['username'];
      const password = c.secrets['password'];
      if (h !== 'authorization') return wrong('Authorization');
      if (user === undefined || password === undefined) return missing;
      return {
        ok: true,
        value: `Basic ${base64Utf8(`${user}:${password}`)}`,
      };
    }
    case 'api_key': {
      const want = c.config['header'];
      const key = c.secrets['key'];
      if (want === undefined || key === undefined) return missing;
      return h === want.toLowerCase() ? { ok: true, value: key } : wrong(want);
    }
    case 'mcp':
      // Its token is for the MCP server's own client (REQ-470), not a header an HTTP step sends.
      return {
        ok: false,
        message: `connection ${name} is an mcp connection, which only an agent's MCP tools use`,
      };
    default:
      return {
        ok: false,
        message: `connection ${name} is a ${c.type} connection, which signs the request and can't be a header value`,
      };
  }
}

/** The opened credentials as a string map, or null when they aren't one. */
export function parseCredentials(json: string): Readonly<Record<string, string>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string') return null;
    out[k] = v;
  }
  return out;
}

const HMAC_HASH = { sha256: 'SHA-256', sha512: 'SHA-512' } as const;

/**
 * An hmac connection's signature over the exact body bytes (REQ-465, D-1277): the HMAC of the
 * UTF-8 body under the secret's UTF-8 bytes, in the connection's encoding, with no prefix. Web
 * Crypto keeps the engine free of Node imports.
 */
export async function signBody(
  body: string,
  key: string,
  algorithm: keyof typeof HMAC_HASH,
  encoding: 'hex' | 'base64',
): Promise<string> {
  const utf8 = new TextEncoder();
  const imported = await crypto.subtle.importKey(
    'raw',
    utf8.encode(key),
    { name: 'HMAC', hash: HMAC_HASH[algorithm] },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', imported, utf8.encode(body)));
  if (encoding === 'hex') return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  let binary = '';
  for (const byte of mac) binary += String.fromCharCode(byte);
  return btoa(binary);
}
