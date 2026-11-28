import { chainFor, type Target } from '../domain/aliases.js';
import { PrismError, type PrismErrorCode } from '../domain/errors.js';
import { hashKey, type VirtualKey } from '../domain/keys.js';
import { costMicros, estimatePromptTokens, formatUsd, holdMicros } from '../domain/prices.js';
import type {
  ChatBody,
  GatewayLog,
  KeyStore,
  Meter,
  RequestLog,
  RequestRow,
  Upstream,
  UpstreamFailure,
} from './ports.js';

export interface ChatRequest {
  readonly apiKey: string | undefined;
  readonly model: string;
  readonly messages: readonly { readonly content: string }[];
  readonly maxTokens: number | undefined;
  /** The optional fields the controller allows (D-237), forwarded unchanged. */
  readonly body: ChatBody;
  /** Relay's x-prism-timeout-ms: what's left of the caller's deadline. */
  readonly deadlineMs: number | undefined;
  readonly idempotencyKey: string | undefined;
  readonly traceId: string | undefined;
  readonly otelTraceId: string | undefined;
}

export interface ChatReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface GatewayConfig {
  readonly attemptTimeoutMs: number;
  /** An attempt with less time than this left isn't started (REQ-128). */
  readonly minAttemptMs: number;
  readonly defaultMaxTokens: number;
  /** How long a hold outlives the call's own deadline before the sweeper may expire it. */
  readonly holdGraceMs: number;
}

export interface GatewayDeps {
  readonly keys: KeyStore;
  readonly meter: Meter;
  readonly upstream: Upstream;
  readonly requests: RequestLog;
  readonly log: GatewayLog;
  readonly newId: () => string;
  readonly now: () => number;
}

type MutableRow = { -readonly [K in keyof RequestRow]: RequestRow[K] };

const FAILURE_CODE: Record<UpstreamFailure, PrismErrorCode> = {
  rate_limited: 'upstream_rate_limited',
  unavailable: 'upstream_unavailable',
  timeout: 'upstream_timeout',
  rejected: 'upstream_rejected',
};

function errorReply(err: PrismError): ChatReply {
  return {
    status: err.status,
    headers:
      err.retryAfterSeconds === undefined ? {} : { 'retry-after': String(err.retryAfterSeconds) },
    body: { error: { code: err.code, message: err.message } },
  };
}

export function createGatewayService(config: GatewayConfig, deps: GatewayDeps) {
  async function authenticate(apiKey: string | undefined): Promise<VirtualKey> {
    const key = apiKey === undefined ? undefined : await deps.keys.findByHash(hashKey(apiKey));
    // A missing, unknown and disabled key look the same to the caller.
    if (key?.enabled !== true) throw new PrismError('invalid_api_key', 'invalid API key');
    return key;
  }

  return {
    async chat(req: ChatRequest): Promise<ChatReply> {
      const started = deps.now();
      const id = deps.newId();
      const row: MutableRow = {
        id,
        keyId: null,
        alias: req.model,
        provider: null,
        model: null,
        status: 0,
        errorCode: null,
        promptTokens: null,
        completionTokens: null,
        costMicros: 0n,
        fallback: false,
        latencyMs: 0,
        idempotencyKey: req.idempotencyKey ?? null,
        traceId: req.traceId ?? null,
        otelTraceId: req.otelTraceId ?? null,
      };
      let reply: ChatReply;
      try {
        reply = await run(req, row, started, id);
      } catch (err) {
        if (!(err instanceof PrismError)) {
          // A bug or a lost database: the row still records the call, then the 500 goes back.
          row.status = 500;
          row.errorCode = 'internal';
          row.latencyMs = Math.max(0, Math.round(deps.now() - started));
          await writeRow(row);
          throw err;
        }
        reply = errorReply(err);
        row.errorCode = err.code;
      }
      row.status = reply.status;
      row.latencyMs = Math.max(0, Math.round(deps.now() - started));
      await writeRow(row);
      return reply;
    },
  };

  /**
   * A lost log row is logged, never turned into an error: the reply may already carry a paid
   * answer, and a 500 would make Relay call upstream again.
   */
  async function writeRow(row: RequestRow): Promise<void> {
    try {
      await deps.requests.write(row);
    } catch (err) {
      deps.log.warn({ err, request_id: row.id }, 'request log write failed');
    }
  }

  async function run(
    req: ChatRequest,
    row: MutableRow,
    started: number,
    reservationId: string,
  ): Promise<ChatReply> {
    const key = await authenticate(req.apiKey);
    row.keyId = key.id;
    const chain = chainFor(req.model);
    if (chain === undefined || !key.allowedModels.includes(req.model)) {
      throw new PrismError('model_not_allowed', `model ${req.model} is not allowed for this key`);
    }
    // The caller's deadline, never longer than one full pass, so a huge header can't keep a
    // hold alive past what the attempts could use.
    const fullPassMs = config.attemptTimeoutMs * chain.length;
    const budgetMs = Math.min(req.deadlineMs ?? fullPassMs, fullPassMs);
    // Nothing would be started, so don't spend a rate slot or a hold on it (REQ-128).
    if (budgetMs < config.minAttemptMs) {
      throw new PrismError('deadline_exceeded', 'no time left for an attempt');
    }
    const maxTokens = req.maxTokens ?? config.defaultMaxTokens;
    const hold = holdMicros(chain, estimatePromptTokens(req.messages), maxTokens);
    const admission = await deps.meter.admit({
      key,
      reservationId,
      holdMicros: hold,
      holdForMs: budgetMs + config.holdGraceMs,
    });
    if (admission.kind === 'rate_limited') {
      throw new PrismError(
        'rate_limited',
        'requests per minute exceeded',
        admission.retryAfterSeconds,
      );
    }
    if (admission.kind === 'budget_exhausted') {
      throw new PrismError('budget_exhausted', 'monthly budget exhausted');
    }

    let charged = 0n;
    try {
      const body = { ...req.body, max_tokens: maxTokens };
      let last: PrismError = new PrismError('deadline_exceeded', 'no time left for an attempt');
      for (const [i, target] of chain.entries()) {
        const left = budgetMs - (deps.now() - started);
        // Whole milliseconds: the clock is fractional, and timers want integers.
        const timeoutMs = Math.floor(Math.min(config.attemptTimeoutMs, left));
        // An attempt that can't fit the caller's deadline isn't started (REQ-128).
        if (timeoutMs < config.minAttemptMs) break;
        const result = await deps.upstream.call({ target, body, timeoutMs });
        if (result.kind === 'ok') {
          const usage = result.usage;
          // No usable usage from the provider: charge the whole hold rather than nothing.
          charged =
            usage === undefined ? hold : costMicros(target.model, usage.prompt, usage.completion);
          row.provider = target.provider;
          row.model = target.model;
          row.promptTokens = usage?.prompt ?? null;
          row.completionTokens = usage?.completion ?? null;
          row.costMicros = charged;
          row.fallback = i > 0;
          return { status: 200, headers: prismHeaders(target, i > 0, charged), body: result.body };
        }
        row.provider = target.provider;
        row.model = target.model;
        row.fallback = i > 0;
        last = new PrismError(
          FAILURE_CODE[result.failure],
          `${target.provider}: ${result.message}`,
        );
        // A 4xx from upstream is the request's fault; the next target would refuse it too.
        if (result.failure === 'rejected') break;
      }
      throw last;
    } finally {
      // A failed call costs nothing; either way the hold is released. A settle that throws is
      // tried once more, then logged, and the reply still goes back: the sweeper expires the
      // hold later and the call goes uncharged (D-237).
      try {
        const settled = await deps.meter
          .settle(reservationId, charged)
          .catch(() => deps.meter.settle(reservationId, charged));
        if (!settled) {
          deps.log.warn(
            { reservation_id: reservationId },
            'late settle: reservation already expired',
          );
        }
      } catch (err) {
        deps.log.warn(
          { err, reservation_id: reservationId },
          'settle failed; the sweeper will expire the hold',
        );
      }
    }
  }
}

function prismHeaders(target: Target, fallback: boolean, cost: bigint): Record<string, string> {
  return {
    'x-prism-provider': target.provider,
    'x-prism-fallback': String(fallback),
    'x-prism-cost-usd': formatUsd(cost),
    // There is no cache, so every call is a miss (REQ-121).
    'x-prism-cache': 'miss',
  };
}

export type GatewayService = ReturnType<typeof createGatewayService>;
