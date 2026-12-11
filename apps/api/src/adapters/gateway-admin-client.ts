import {
  exchange,
  type ProviderConnectionInput,
  type ProviderKeyInput,
  type RouteCompleteRequest,
  type RouteInput,
  type RouteRetire,
} from '@relay/clients';
import { isIP } from 'node:net';
import type { GatewayKeyInput } from '@relay/contract';
import { UpstreamError, type UpstreamErrorCode } from '@relay/engine';
import { z } from 'zod';
import { shutdownSignal } from '../shutdown-signal.js';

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
  /** The gateway's per-connection health and breaker state (REQ-421). */
  | { readonly operation: 'health' }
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
        'refused' | 'not_found' | 'connection_limit' | 'rotation_in_progress' | 'key_limit';
    }
  // A reason code (an UpstreamError code, a status or a shape flag) for the log, never a body.
  | { readonly kind: 'unavailable'; readonly reason: ConnectionUnavailableReason };

export type ConnectionUnavailableReason =
  | UpstreamErrorCode
  | 'insecure_admin_transport'
  | 'response_too_large'
  | 'unparsed_json'
  | `status_${number}`;

// The overload keeps the number in the type that String() (required by lint) widens away.
function statusReason(status: number): `status_${number}`;
function statusReason(status: number): string {
  return `status_${String(status)}`;
}

export type RouteRequest =
  | { readonly operation: 'list' }
  | { readonly operation: 'history'; readonly alias: string }
  | { readonly operation: 'save'; readonly alias: string; readonly input: RouteInput }
  | { readonly operation: 'retire'; readonly alias: string; readonly input: RouteRetire }
  /** One test prompt through the route as the workspace's run key (REQ-426). */
  | { readonly operation: 'test'; readonly alias: string }
  /** One simulator model call through the route as the run key (REQ-338). */
  | {
      readonly operation: 'complete';
      readonly alias: string;
      readonly input: RouteCompleteRequest;
    };

export type RouteStepReason =
  'unknown_connection' | 'unknown_model' | 'no_structured_output' | 'data_controls';

export type RouteAnswer =
  | { readonly kind: 'ok'; readonly body: unknown }
  | { readonly kind: 'invalid_step'; readonly index: number; readonly reason: RouteStepReason }
  | { readonly kind: 'conflict'; readonly latestVersion: number }
  /** A save asked a zero-retention route to keep answers in the cache (REQ-422). */
  | { readonly kind: 'cache_zero_retention' }
  | { readonly kind: 'refused' | 'not_found' | 'route_limit' | 'version_limit' }
  /** A test asked of a workspace whose run key the gateway doesn't hold (REQ-426). */
  | { readonly kind: 'run_key_missing' }
  /** The reason is for the log only. */
  | { readonly kind: 'unavailable'; readonly reason: string };

export type RunKeyAnswer =
  /** The key itself: the caller seals it and never logs or returns it. */
  | { readonly kind: 'ok'; readonly keyId: string; readonly key: string }
  /** Another key holds the run key's id at the gateway, so nothing was minted. */
  | { readonly kind: 'taken' }
  /**
   * The gateway may or may not have minted: a timeout or a lost answer can hide a new key. The
   * reason is for the log only.
   */
  | { readonly kind: 'unavailable'; readonly reason: string };

export type GatewayKeyRequest =
  | { readonly operation: 'list' }
  | { readonly operation: 'mint'; readonly input: GatewayKeyInput }
  | { readonly operation: 'revoke'; readonly keyId: string };

export type GatewayKeyAnswer =
  /** A mint's body holds the key: the caller returns it once and never logs it. */
  | { readonly kind: 'ok'; readonly body: unknown }
  | { readonly kind: 'refused' | 'unknown_route' | 'key_limit' | 'not_found' }
  /** A mint or revoke may still have landed. The reason is for the log only. */
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface GatewayAdmin {
  connection(workspaceId: string, request: ConnectionRequest): Promise<ConnectionAnswer>;
  /** A workspace's named routes (REQ-415). */
  route(workspaceId: string, request: RouteRequest): Promise<RouteAnswer>;
  /** Keys for apps outside Relay (REQ-423); the gateway keeps only their hashes. */
  gatewayKey(workspaceId: string, request: GatewayKeyRequest): Promise<GatewayKeyAnswer>;
  /** Mints the workspace's run key; the gateway keeps only its hash (REQ-416). */
  mintRunKey(workspaceId: string): Promise<RunKeyAnswer>;
  /** `GET /admin/requests` with these query parameters (REQ-419). */
  listRequests(params: Readonly<Record<string, string>>): Promise<GatewayAnswer>;
  /** `GET /admin/capture` for one workspace (REQ-424). */
  getCapture(workspaceId: string): Promise<GatewayAnswer>;
  /** `PUT /admin/capture` for one workspace; answers its row before and after (REQ-424). */
  setCapture(
    workspaceId: string,
    change: Readonly<Record<string, unknown>>,
  ): Promise<GatewayAnswer>;
  /** `DELETE /admin/capture` removes one workspace's row only at the given version (REQ-424). */
  removeCapture(workspaceId: string, updatedAt: string): Promise<GatewayAnswer>;
  /** `GET /admin/requests/{id}/content`, only from the workspace's own bodies (REQ-424). */
  getContent(workspaceId: string, requestId: string): Promise<GatewayAnswer>;
}

// 200 rows of about 700 bytes each, with room; a bigger answer is a broken gateway. A stored
// prompt is bounded by the gateway's own request size, under this.
const MAX_RESPONSE_BYTES = 1024 * 1024;
// A route's whole history: up to 1000 versions of 8 steps, about 1.3 MB, with room.
const MAX_ROUTE_HISTORY_BYTES = 4 * 1024 * 1024;
// The gateway cuts a route test or completion to 30 s (REQ-426, REQ-338); the rest is room for
// its own answer.
const ROUTE_TEST_TIMEOUT_MS = 35_000;

const ConnectionLimitError = z.object({ error: z.object({ code: z.literal('connection_limit') }) });
const KeyConflict = z.object({
  error: z.object({ code: z.enum(['rotation_in_progress', 'key_limit']) }),
});

const RouteRefusal = z.object({
  error: z.discriminatedUnion('code', [
    z.object({
      code: z.literal('invalid_route_step'),
      index: z.int().min(0).max(7),
      reason: z.enum([
        'unknown_connection',
        'unknown_model',
        'no_structured_output',
        'data_controls',
      ]),
    }),
    z.object({ code: z.literal('route_version_conflict'), latestVersion: z.int().min(0) }),
    z.object({ code: z.literal('route_cache_zero_retention') }),
    z.object({ code: z.literal('route_limit') }),
    z.object({ code: z.literal('route_version_limit') }),
  ]),
});

const RunKeyMint = z.strictObject({
  keyId: z.string(),
  key: z.string().regex(/^prk_[A-Za-z0-9_-]{43}$/),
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
    method: 'DELETE' | 'GET' | 'PUT',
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
          signal: shutdownSignal,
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

  // Capture is per workspace (REQ-424 part five); the gateway checks the id's shape again.
  const inWorkspace = (path: string, workspaceId: string): URL => {
    const url = new URL(path, base);
    url.searchParams.set('workspace_id', workspaceId);
    return url;
  };

  return {
    async connection(workspaceId, request) {
      const url = new URL(`admin/workspaces/${encodeURIComponent(workspaceId)}/connections`, base);
      if (!secureGatewayAdminUrl(url, s.trustedLocalOrigin)) {
        return { kind: 'unavailable', reason: 'insecure_admin_transport' };
      }
      let method: 'GET' | 'POST' | 'PUT';
      let json: unknown;
      switch (request.operation) {
        case 'list':
          method = 'GET';
          break;
        case 'health':
          method = 'GET';
          url.pathname += '/health';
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
            signal: shutdownSignal,
          },
        );
        // A health read takes no input, so a 400 there is the gateway's fault, not the caller's.
        if (response.status === 400 && request.operation !== 'health') {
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
          request.operation !== 'health' &&
          request.operation !== 'register'
        ) {
          return { kind: 'not_found' };
        }
        if (response.status === 409 && request.operation === 'rotate') {
          const conflict = KeyConflict.safeParse(response.body);
          if (conflict.success) return { kind: conflict.data.error.code };
        }
        if (response.tooLarge) return { kind: 'unavailable', reason: 'response_too_large' };
        if (response.unparsedJson) return { kind: 'unavailable', reason: 'unparsed_json' };
        if (response.status === 200) return { kind: 'ok', body: response.body };
        return { kind: 'unavailable', reason: statusReason(response.status) };
      } catch (err) {
        // A transport failure is an outcome; anything else is a bug. Only its class is kept:
        // the error handler logs causes in full, and a message can carry the gateway address.
        if (err instanceof UpstreamError) return { kind: 'unavailable', reason: err.code };
        const kind = err instanceof Error ? err.name : typeof err;
        // eslint-disable-next-line preserve-caught-error -- the cause's message can name the gateway address, which must not reach the log
        throw new Error(`provider connection request failed (${kind})`);
      }
    },
    async gatewayKey(workspaceId, request) {
      const url = new URL(`admin/workspaces/${encodeURIComponent(workspaceId)}/gateway-keys`, base);
      if (!secureGatewayAdminUrl(url, s.trustedLocalOrigin)) {
        return { kind: 'unavailable', reason: 'insecure_admin_transport' };
      }
      if (request.operation === 'revoke') {
        url.pathname += `/${encodeURIComponent(request.keyId)}/revoke`;
      }
      let response;
      try {
        response = await exchange(
          {
            method: request.operation === 'list' ? 'GET' : 'POST',
            url: url.toString(),
            headers: { authorization: `Bearer ${s.adminToken}` },
            ...(request.operation === 'mint' ? { json: request.input } : {}),
          },
          {
            timeoutMs: s.timeoutMs,
            maxResponseBytes: MAX_RESPONSE_BYTES,
            signal: shutdownSignal,
          },
        );
      } catch (err) {
        // A transport failure is an outcome; anything else is a bug and keeps its stack.
        if (err instanceof UpstreamError) return { kind: 'unavailable', reason: err.code };
        throw new Error('gateway key request failed', { cause: err });
      }
      if (response.tooLarge) return { kind: 'unavailable', reason: 'response_too_large' };
      if (response.unparsedJson) return { kind: 'unavailable', reason: 'unparsed_json' };
      const code = codeOf(response.body);
      const expected = request.operation === 'mint' ? 201 : 200;
      if (response.status === expected) return { kind: 'ok', body: response.body };
      if (response.status === 400) {
        return { kind: code === 'unknown_route' ? 'unknown_route' : 'refused' };
      }
      if (response.status === 409 && code === 'key_limit_reached') return { kind: 'key_limit' };
      // Only the gateway's own not_found means no such key; a bare 404 is a gateway without the
      // feature turned on, which is a misconfiguration.
      if (response.status === 404 && request.operation === 'revoke' && code === 'not_found') {
        return { kind: 'not_found' };
      }
      return { kind: 'unavailable', reason: `status_${String(response.status)}` };
    },
    async mintRunKey(workspaceId) {
      const url = new URL(`admin/workspaces/${encodeURIComponent(workspaceId)}/run-key`, base);
      if (!secureGatewayAdminUrl(url, s.trustedLocalOrigin)) {
        return { kind: 'unavailable', reason: 'insecure_admin_transport' };
      }
      let response;
      try {
        response = await exchange(
          {
            method: 'POST',
            url: url.toString(),
            headers: { authorization: `Bearer ${s.adminToken}` },
          },
          {
            timeoutMs: s.timeoutMs,
            maxResponseBytes: MAX_RESPONSE_BYTES,
            signal: shutdownSignal,
          },
        );
      } catch (err) {
        return {
          kind: 'unavailable',
          reason: err instanceof UpstreamError ? err.code : 'unreachable',
        };
      }
      if (response.tooLarge) return { kind: 'unavailable', reason: 'response_too_large' };
      if (response.unparsedJson) return { kind: 'unavailable', reason: 'unparsed_json' };
      if (response.status === 409 && codeOf(response.body) === 'run_key_taken') {
        return { kind: 'taken' };
      }
      if (response.status !== 200) {
        return { kind: 'unavailable', reason: `status_${String(response.status)}` };
      }
      const minted = RunKeyMint.safeParse(response.body);
      if (!minted.success) return { kind: 'unavailable', reason: 'unexpected_shape' };
      // A key for any other workspace must never be stored as this one's.
      if (minted.data.keyId !== `run:${workspaceId}`) {
        return { kind: 'unavailable', reason: 'unexpected_key_id' };
      }
      return { kind: 'ok', keyId: minted.data.keyId, key: minted.data.key };
    },
    async route(workspaceId, request) {
      const url = new URL(`admin/workspaces/${encodeURIComponent(workspaceId)}/routes`, base);
      if (!secureGatewayAdminUrl(url, s.trustedLocalOrigin)) {
        return { kind: 'unavailable', reason: 'insecure_admin_transport' };
      }
      let method: 'GET' | 'POST' = 'GET';
      let json: unknown;
      if (request.operation !== 'list') {
        url.pathname += `/${encodeURIComponent(request.alias)}`;
      }
      if (request.operation === 'save') {
        method = 'POST';
        json = request.input;
      } else if (request.operation === 'retire') {
        method = 'POST';
        url.pathname += '/retire';
        json = request.input;
      } else if (request.operation === 'test') {
        method = 'POST';
        url.pathname += '/test';
        json = {};
      } else if (request.operation === 'complete') {
        method = 'POST';
        url.pathname += '/complete';
        json = request.input;
      }
      const calls = request.operation === 'test' || request.operation === 'complete';
      try {
        const response = await exchange(
          {
            method,
            url: url.toString(),
            headers: { authorization: `Bearer ${s.adminToken}` },
            json,
          },
          {
            timeoutMs: calls ? ROUTE_TEST_TIMEOUT_MS : s.timeoutMs,
            maxResponseBytes:
              request.operation === 'history' ? MAX_ROUTE_HISTORY_BYTES : MAX_RESPONSE_BYTES,
            signal: shutdownSignal,
          },
        );
        if (response.tooLarge) return { kind: 'unavailable', reason: 'response_too_large' };
        if (response.unparsedJson) return { kind: 'unavailable', reason: 'unparsed_json' };
        if (response.status === 200) return { kind: 'ok', body: response.body };
        if (calls && response.status === 409 && codeOf(response.body) === 'run_key_missing') {
          return { kind: 'run_key_missing' };
        }
        if (response.status === 400 || response.status === 409) {
          const refusal = RouteRefusal.safeParse(response.body);
          if (refusal.success) {
            const e = refusal.data.error;
            switch (e.code) {
              case 'invalid_route_step':
                return { kind: 'invalid_step', index: e.index, reason: e.reason };
              case 'route_version_conflict':
                return { kind: 'conflict', latestVersion: e.latestVersion };
              case 'route_cache_zero_retention':
                return { kind: 'cache_zero_retention' };
              case 'route_limit':
                return { kind: 'route_limit' };
              case 'route_version_limit':
                return { kind: 'version_limit' };
            }
          }
          return response.status === 400
            ? { kind: 'refused' }
            : { kind: 'unavailable', reason: 'unexpected_conflict' };
        }
        // Only the gateway's own not_found means no such route; a bare 404 is a missing endpoint.
        if (
          response.status === 404 &&
          request.operation !== 'list' &&
          codeOf(response.body) === 'not_found'
        ) {
          return { kind: 'not_found' };
        }
        return { kind: 'unavailable', reason: `status_${String(response.status)}` };
      } catch {
        return { kind: 'unavailable', reason: 'unreachable' };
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
    getCapture(workspaceId) {
      return call('GET', inWorkspace('admin/capture', workspaceId));
    },
    setCapture(workspaceId, change) {
      return call('PUT', inWorkspace('admin/capture', workspaceId), { body: change });
    },
    removeCapture(workspaceId, updatedAt) {
      const url = inWorkspace('admin/capture', workspaceId);
      url.searchParams.set('updated_at', updatedAt);
      return call('DELETE', url);
    },
    getContent(workspaceId, requestId) {
      const path = `admin/requests/${encodeURIComponent(requestId)}/content`;
      return call('GET', inWorkspace(path, workspaceId), { lookup: true });
    },
  };
}
