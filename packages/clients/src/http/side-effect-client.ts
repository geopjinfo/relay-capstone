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
 * with the REQ-054 class for anything but a usable 2xx (or a status the request lists, REQ-572).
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
        ...(req.binary === true ? { binary: true } : {}),
        ...(req.method === 'GET' || req.method === 'HEAD'
          ? {}
          : req.rawBody !== undefined
            ? { rawJson: req.rawBody }
            : req.body === undefined
              ? {}
              : { json: req.body }),
      },
      {
        timeoutMs: Math.min(this.config.timeoutMs, req.timeoutMs ?? Infinity),
        maxResponseBytes: Math.min(this.config.maxResponseBytes, req.maxResponseBytes ?? Infinity),
        signal,
        dispatcher: this.config.dispatcher,
      },
    );
    const answered =
      req.successStatuses === undefined
        ? res.status >= 200 && res.status <= 299
        : req.successStatuses.includes(res.status);
    if (!answered) {
      throw new UpstreamError(
        'upstream_http',
        classifyHttpStatus(res.status),
        `upstream answered ${String(res.status)}`,
        { status: res.status, body: res.body },
      );
    }
    const replayed = res.headers['x-mockworld-replayed'] === 'true';
    // An answer the node can't use still landed, so the trace keeps its status and replay flag (D-087).
    if (res.tooLarge) {
      throw new UpstreamError(
        'response_too_large',
        'permanent',
        `upstream response is over ${String(Math.min(this.config.maxResponseBytes, req.maxResponseBytes ?? Infinity))} bytes`,
        { status: res.status, replayed },
      );
    }
    if (res.unparsedJson) {
      throw new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        'upstream sent application/json that does not parse',
        { status: res.status, replayed },
      );
    }
    return { status: res.status, body: res.body, replayed };
  }
}
