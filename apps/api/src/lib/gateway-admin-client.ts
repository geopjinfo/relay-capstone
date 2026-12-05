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
  /** Unreachable, timed out, our token refused, or any other answer; the reason is for the log. */
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface GatewayAdmin {
  /** `GET /admin/requests` with these query parameters (REQ-419). */
  listRequests(params: Readonly<Record<string, string>>): Promise<GatewayAnswer>;
}

// 200 rows of about 700 bytes each, with room; a bigger answer is a broken gateway.
const MAX_RESPONSE_BYTES = 1024 * 1024;

function messageOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const err = body.error;
  if (typeof err !== 'object' || err === null || !('message' in err)) return undefined;
  return typeof err.message === 'string' ? err.message.slice(0, 200) : undefined;
}

/** The api's one client for the gateway's admin API (ADR-0006). The token never leaves the header. */
export function createGatewayAdmin(s: GatewayAdminSettings): GatewayAdmin {
  const base = s.adminUrl.endsWith('/') ? s.adminUrl : `${s.adminUrl}/`;
  return {
    async listRequests(params) {
      const url = new URL('admin/requests', base);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      let res;
      try {
        res = await exchange(
          {
            method: 'GET',
            url: url.toString(),
            headers: { authorization: `Bearer ${s.adminToken}` },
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
      return { kind: 'unavailable', reason: `status_${String(res.status)}` };
    },
  };
}
