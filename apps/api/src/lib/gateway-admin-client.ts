import { exchange } from '@relay/clients';
import { UpstreamError } from '@relay/engine';

export interface GatewayAdminSettings {
  readonly adminUrl: string;
  readonly adminToken: string;
  readonly timeoutMs: number;
}

/** What the gateway said, without its status codes leaking past this file. */
export type GatewayAnswer =
  | { readonly kind: 'ok'; readonly body: unknown }
  /** A 400: the gateway refused the query (a bad cursor or time), so the caller's fault. */
  | { readonly kind: 'refused'; readonly message: string }
  /** A 404 on a lookup by id: the gateway holds nothing for it. */
  | { readonly kind: 'missing'; readonly message: string }
  /** Unreachable, timed out, our token refused, or any other answer; the reason is for the log. */
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface GatewayAdmin {
  /** `GET /admin/requests` with these query parameters (REQ-419). */
  listRequests(params: Readonly<Record<string, string>>): Promise<GatewayAnswer>;
  /** `GET /admin/capture` (REQ-424). */
  getCapture(): Promise<GatewayAnswer>;
  /** `PUT /admin/capture`; answers the row before and after (REQ-424). */
  setCapture(change: Readonly<Record<string, unknown>>): Promise<GatewayAnswer>;
  /** `GET /admin/requests/{id}/content` (REQ-424). */
  getContent(requestId: string): Promise<GatewayAnswer>;
}

// 200 rows of about 700 bytes each, with room; a bigger answer is a broken gateway. A stored
// prompt is bounded by the gateway's own request size, under this.
const MAX_RESPONSE_BYTES = 1024 * 1024;

function codeOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const err = body.error;
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

function messageOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const err = body.error;
  if (typeof err !== 'object' || err === null || !('message' in err)) return undefined;
  return typeof err.message === 'string' ? err.message.slice(0, 200) : undefined;
}

/** The api's one client for the gateway's admin API (ADR-0006). The token never leaves the header. */
export function createGatewayAdmin(s: GatewayAdminSettings): GatewayAdmin {
  const base = s.adminUrl.endsWith('/') ? s.adminUrl : `${s.adminUrl}/`;

  async function call(
    method: 'GET' | 'PUT',
    url: URL,
    opts: { readonly body?: unknown; readonly lookup?: boolean } = {},
  ): Promise<GatewayAnswer> {
    let res;
    try {
      res = await exchange(
        {
          method,
          url: url.toString(),
          headers: { authorization: `Bearer ${s.adminToken}` },
          ...(opts.body === undefined ? {} : { json: opts.body }),
        },
        {
          timeoutMs: s.timeoutMs,
          maxResponseBytes: MAX_RESPONSE_BYTES,
          signal: new AbortController().signal,
        },
      );
    } catch (err) {
      if (err instanceof UpstreamError) return { kind: 'unavailable', reason: err.code };
      throw err;
    }
    if (res.tooLarge) return { kind: 'unavailable', reason: 'response_too_large' };
    if (res.unparsedJson) return { kind: 'unavailable', reason: 'unparsed_json' };
    if (res.status === 200) return { kind: 'ok', body: res.body };
    if (res.status === 400) {
      return { kind: 'refused', message: messageOf(res.body) ?? 'the gateway refused the query' };
    }
    // Only a lookup by id can be missing, and only the gateway's own not_found says so; a bare
    // 404 is a gateway without the route, which is a misconfiguration, not an empty answer.
    if (res.status === 404 && opts.lookup === true && codeOf(res.body) === 'not_found') {
      return { kind: 'missing', message: messageOf(res.body) ?? 'not found' };
    }
    return { kind: 'unavailable', reason: `status_${String(res.status)}` };
  }

  return {
    listRequests(params) {
      const url = new URL('admin/requests', base);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      return call('GET', url);
    },
    getCapture() {
      return call('GET', new URL('admin/capture', base));
    },
    setCapture(change) {
      return call('PUT', new URL('admin/capture', base), { body: change });
    },
    getContent(requestId) {
      return call('GET', new URL(`admin/requests/${encodeURIComponent(requestId)}/content`, base), {
        lookup: true,
      });
    },
  };
}
