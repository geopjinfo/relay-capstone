import { exchange, type ProviderConnectionInput, type ProviderKeyInput } from '@relay/clients';
import { isIP } from 'node:net';
import { UpstreamError } from '@relay/engine';
import { z } from 'zod';

export {
  ProviderConnection,
  ProviderConnectionEnabled,
  ProviderConnectionInput,
  ProviderConnectionList,
  ProviderConnectionParams,
  ProviderConnectionTest,
  ProviderKeyInput,
  ProviderKeyList,
  ProviderKeyParams,
  ProviderModelList,
} from '@relay/clients';

export interface GatewayAdminSettings {
  readonly adminUrl: string;
  readonly adminToken: string;
  readonly timeoutMs: number;
  readonly trustedLocalOrigin?: string;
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

export type ConnectionRequest =
  | { readonly operation: 'list' }
  | { readonly operation: 'register'; readonly input: ProviderConnectionInput }
  | { readonly operation: 'test'; readonly id: string }
  | { readonly operation: 'setEnabled'; readonly id: string; readonly enabled: boolean }
  | { readonly operation: 'keys'; readonly id: string }
  | { readonly operation: 'models'; readonly id: string }
  | { readonly operation: 'rotate'; readonly id: string; readonly input: ProviderKeyInput }
  | { readonly operation: 'revoke'; readonly id: string; readonly keyId: string };

export type ConnectionAnswer =
  | { readonly kind: 'ok'; readonly body: unknown }
  | {
      readonly kind:
        | 'refused'
        | 'not_found'
        | 'unavailable'
        | 'connection_limit'
        | 'rotation_in_progress'
        | 'key_limit';
    };

export interface GatewayAdmin {
  connection(workspaceId: string, request: ConnectionRequest): Promise<ConnectionAnswer>;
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

const ConnectionLimitError = z.object({ error: z.object({ code: z.literal('connection_limit') }) });
const KeyConflict = z.object({
  error: z.object({ code: z.enum(['rotation_in_progress', 'key_limit']) }),
});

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

export function secureGatewayAdminUrl(url: URL, trustedLocalOrigin?: string): boolean {
  const host = url.hostname;
  const local =
    host === 'localhost' || host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && (local || url.origin === trustedLocalOrigin))
  );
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
    async connection(workspaceId, request) {
      const url = new URL(`admin/workspaces/${encodeURIComponent(workspaceId)}/connections`, base);
      if (!secureGatewayAdminUrl(url, s.trustedLocalOrigin)) return { kind: 'unavailable' };
      let method: 'GET' | 'POST' | 'PUT';
      let json: unknown;
      switch (request.operation) {
        case 'list':
          method = 'GET';
          break;
        case 'register':
          method = 'POST';
          json = request.input;
          break;
        case 'test':
          method = 'POST';
          url.pathname += `/${encodeURIComponent(request.id)}/test`;
          break;
        case 'setEnabled':
          method = 'PUT';
          url.pathname += `/${encodeURIComponent(request.id)}/enabled`;
          json = { enabled: request.enabled };
          break;
        case 'models':
          method = 'GET';
          url.pathname += `/${encodeURIComponent(request.id)}/models`;
          break;
        case 'keys':
          method = 'GET';
          url.pathname += `/${encodeURIComponent(request.id)}/keys`;
          break;
        case 'rotate':
          method = 'POST';
          url.pathname += `/${encodeURIComponent(request.id)}/keys`;
          json = request.input;
          break;
        case 'revoke':
          method = 'POST';
          url.pathname += `/${encodeURIComponent(request.id)}/keys/${encodeURIComponent(request.keyId)}/revoke`;
          break;
      }
      try {
        const response = await exchange(
          {
            method,
            url: url.toString(),
            headers: { authorization: `Bearer ${s.adminToken}` },
            json,
          },
          {
            timeoutMs: s.timeoutMs,
            maxResponseBytes: MAX_RESPONSE_BYTES,
            signal: new AbortController().signal,
          },
        );
        if (response.status === 400) {
          if (
            request.operation === 'register' &&
            ConnectionLimitError.safeParse(response.body).success
          ) {
            return { kind: 'connection_limit' };
          }
          return { kind: 'refused' };
        }
        if (
          response.status === 404 &&
          request.operation !== 'list' &&
          request.operation !== 'register'
        ) {
          return { kind: 'not_found' };
        }
        if (response.status === 409 && request.operation === 'rotate') {
          const conflict = KeyConflict.safeParse(response.body);
          if (conflict.success) return { kind: conflict.data.error.code };
        }
        if (response.status === 200 && !response.tooLarge && !response.unparsedJson) {
          return { kind: 'ok', body: response.body };
        }
        return { kind: 'unavailable' };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    async listRequests(params) {
      const url = new URL('admin/requests', base);
      if (!secureGatewayAdminUrl(url, s.trustedLocalOrigin)) {
        return { kind: 'unavailable', reason: 'insecure_admin_transport' };
      }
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
