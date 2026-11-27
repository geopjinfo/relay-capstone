import {
  classifyHttpStatus,
  UpstreamError,
  type OutboundRequest,
  type OutboundResponse,
  type SideEffectClient,
} from '@relay/engine';
import type { Dispatcher } from 'undici';
import { exchange } from './exchange.js';

export interface HttpSideEffectClientConfig {
  /** HTTP_TIMEOUT_MS, per call. */
  readonly timeoutMs: number;
  /** UPSTREAM_MAX_RESPONSE_BYTES. */
  readonly maxResponseBytes: number;
  readonly dispatcher?: Dispatcher;
}

/**
 * The engine's SideEffectClient over undici, for the mock world and every http_request node.
 * Sends the step's key as Idempotency-Key, reports a receiver replay, and throws UpstreamError
 * with the REQ-054 class for anything but a usable 2xx.
 */
export class HttpSideEffectClient implements SideEffectClient {
  constructor(private readonly config: HttpSideEffectClientConfig) {}

  async send(req: OutboundRequest, signal: AbortSignal): Promise<OutboundResponse> {
    const headers: Record<string, string> = { ...req.headers };
    if (req.idempotencyKey !== undefined) headers['idempotency-key'] = req.idempotencyKey;
    const res = await exchange(
      {
        method: req.method,
        url: req.url,
        headers,
        ...(req.method === 'GET' || req.body === undefined ? {} : { json: req.body }),
      },
      {
        timeoutMs: this.config.timeoutMs,
        maxResponseBytes: this.config.maxResponseBytes,
        signal,
        dispatcher: this.config.dispatcher,
      },
    );
    if (res.status < 200 || res.status > 299) {
      throw new UpstreamError(
        'upstream_http',
        classifyHttpStatus(res.status),
        `upstream answered ${String(res.status)}`,
        { status: res.status, body: res.body },
      );
    }
    if (res.unparsedJson) {
      throw new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        'upstream sent application/json that does not parse',
        { status: res.status },
      );
    }
    return {
      status: res.status,
      body: res.body,
      replayed: res.headers['x-mockworld-replayed'] === 'true',
    };
  }
}
