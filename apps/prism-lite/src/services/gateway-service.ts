import { createHash } from 'node:crypto';
import { chainFor, type Target } from '../domain/aliases.js';
import { errorBody, PrismError, type PrismErrorCode } from '../domain/errors.js';
import { hashKey, type VirtualKey } from '../domain/keys.js';
import { AUTO_MODEL, routeAuto } from '../domain/router/router.js';
import { costMicros, estimatePromptTokens, formatUsd, holdMicros } from '../domain/prices.js';
import { captureText } from '../domain/secret-refs.js';
import type {
  CachedReply,
  CaptureStore,
  Catalog,
  ChatBody,
  GatewayLog,
  KeyStore,
  Meter,
  RequestLog,
  RequestRow,
  ResponseCache,
  Upstream,
  UpstreamFailure,
} from './ports.js';

export interface ChatRequest {
  readonly apiKey: string | undefined;
  readonly model: string;
  readonly messages: readonly { readonly role?: string; readonly content: string }[];
  readonly maxTokens: number | undefined;
  /** The optional fields the controller allows (D-237), forwarded unchanged. */
  readonly body: ChatBody;
  /** Relay's x-prism-timeout-ms: what's left of the caller's deadline. */
  readonly deadlineMs: number | undefined;
  readonly idempotencyKey: string | undefined;
  readonly traceId: string | undefined;
  readonly otelTraceId: string | undefined;
  /** The caller's `x-prism-cache: allow`: this call may be answered from the cache (REQ-280). */
  readonly cacheAllowed?: boolean;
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
  /** PRISM_CACHE_TTL_SECONDS in ms; 0 (the default) turns the exact-match cache off (REQ-280). */
  readonly cacheTtlMs?: number;
  /** Full-jitter backoff before a showcase key's retry n waits up to min(cap, base * 2^n) (REQ-522). */
  readonly retryBaseMs?: number;
  /** The longest wait between retries, however many came before. */
  readonly retryCapMs?: number;
}

const DEFAULT_RETRY_BASE_MS = 200;
const DEFAULT_RETRY_CAP_MS = 2_000;
// Worth trying the same target again; a rejected request would be refused again.
const RETRYABLE: ReadonlySet<UpstreamFailure> = new Set(['rate_limited', 'unavailable', 'timeout']);

export interface GatewayDeps {
  readonly keys: KeyStore;
  readonly meter: Meter;
  readonly upstream: Upstream;
  readonly requests: RequestLog;
  readonly cache?: ResponseCache;
  /** Prompt capture (REQ-419); absent, nothing is ever captured. */
  readonly capture?: CaptureStore;
  /** The loaded pack; absent, the built-in chains and prices. */
  readonly catalog?: Catalog;
  readonly log: GatewayLog;
  readonly newId: () => string;
  readonly now: () => number;
  /** Uniform in [0, 1), for backoff jitter; Math.random when absent. */
  readonly random?: () => number;
  /** A timer; tests pass one that only moves the fake clock. */
  readonly sleep?: (ms: number) => Promise<void>;
}

type MutableRow = { -readonly [K in keyof RequestRow]: RequestRow[K] };

const FAILURE_CODE: Record<UpstreamFailure, PrismErrorCode> = {
  rate_limited: 'upstream_rate_limited',
  unavailable: 'upstream_unavailable',
  timeout: 'upstream_timeout',
  rejected: 'upstream_rejected',
};

/** JSON with object keys sorted at every depth, so equal bodies hash equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  // An undefined array item serialises as null, as JSON.stringify would write it.
  return value === undefined ? 'null' : JSON.stringify(value);
}

function cacheKey(keyId: string, alias: string, maxTokens: number, body: ChatBody): string {
  return createHash('sha256').update(canonical({ keyId, alias, maxTokens, body })).digest('hex');
}

// How long a read of the capture toggle is reused, so a call doesn't pay a query for it.
export const CAPTURE_CHECK_MS = 5_000;

/** The first choice's message text in an OpenAI-shaped body, or null. */
function answerOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('choices' in body)) return null;
  const choices = body.choices;
  if (!Array.isArray(choices)) return null;
  const first: unknown = choices[0];
  if (typeof first !== 'object' || first === null || !('message' in first)) return null;
  const message = first.message;
  if (typeof message !== 'object' || message === null || !('content' in message)) return null;
  return typeof message.content === 'string' ? message.content : null;
}

function errorReply(err: PrismError): ChatReply {
  return {
    status: err.status,
    headers:
      err.retryAfterSeconds === undefined ? {} : { 'retry-after': String(err.retryAfterSeconds) },
    body: errorBody(err),
  };
}

export function createGatewayService(config: GatewayConfig, deps: GatewayDeps) {
  const retryBaseMs = config.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const retryCapMs = config.retryCapMs ?? DEFAULT_RETRY_CAP_MS;
  const random = deps.random ?? Math.random;
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));

  async function authenticate(apiKey: string | undefined): Promise<VirtualKey> {
    const key = apiKey === undefined ? undefined : await deps.keys.findByHash(hashKey(apiKey));
    // A missing, unknown and disabled key look the same to the caller.
    if (key?.enabled !== true) throw new PrismError('invalid_api_key', 'invalid API key');
    return key;
  }

  let captureOn: { readonly value: boolean; readonly at: number } | undefined;
  /** A failed read counts as off: capture stores content, so it must never start by accident. */
  async function capturing(): Promise<boolean> {
    if (deps.capture === undefined) return false;
    const now = deps.now();
    if (captureOn !== undefined && now - captureOn.at < CAPTURE_CHECK_MS) return captureOn.value;
    try {
      captureOn = { value: (await deps.capture.settings()).enabled, at: now };
    } catch (err) {
      deps.log.warn({ err }, 'capture settings read failed; not capturing');
      captureOn = { value: false, at: now };
    }
    return captureOn.value;
  }

  /** Only an authenticated caller's call, after its log row: like the row, a loss is logged. */
  async function capture(row: RequestRow, req: ChatRequest, reply: ChatReply): Promise<void> {
    if (row.keyId === null || !(await capturing())) return;
    const answer = reply.status === 200 ? answerOf(reply.body) : null;
    try {
      await deps.capture?.write({
        requestId: row.id,
        messages: req.messages.map((m) => ({
          role: m.role ?? 'user',
          content: captureText(m.content),
        })),
        answer: answer === null ? null : captureText(answer),
      });
    } catch (err) {
      // The code only: a database error's context can quote the text it refused.
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      deps.log.warn({ code, request_id: row.id }, 'prompt capture write failed');
    }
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
        cacheHit: false,
        cache: 'bypass',
        routeReason: null,
        attempts: 0,
        chargedMicros: 0n,
        chargeStatus: 'none',
      };
      const routed: { reason?: string } = {};
      let reply: ChatReply;
      try {
        reply = await run(req, row, started, id, routed);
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
      // Every reply after an `auto` decision names it, a refusal included, so a caller can see why.
      if (routed.reason !== undefined) {
        reply = { ...reply, headers: { ...reply.headers, 'x-prism-route-reason': routed.reason } };
      }
      row.status = reply.status;
      row.latencyMs = Math.max(0, Math.round(deps.now() - started));
      if (await writeRow(row)) await capture(row, req, reply);
      return reply;
    },
  };

  /**
   * A lost log row is logged, never turned into an error: the reply may already carry a paid
   * answer, and a 500 would make Relay call upstream again.
   */
  async function writeRow(row: RequestRow): Promise<boolean> {
    try {
      await deps.requests.write(row);
      return true;
    } catch (err) {
      deps.log.warn({ err, request_id: row.id }, 'request log write failed');
      return false;
    }
  }

  /** Like the log row, a lost cache write never turns a paid answer into an error. */
  async function store(entry: CachedReply, ttlMs: number): Promise<void> {
    try {
      await deps.cache?.put(entry, ttlMs);
    } catch (err) {
      deps.log.warn({ err, cache_entry: entry.entryHash.slice(0, 12) }, 'cache write failed');
    }
  }

  /** A failed read is a miss: the cache is an optimisation and must never turn into an outage. */
  async function lookup(entryHash: string, keyId: string): Promise<CachedReply | undefined> {
    try {
      return await deps.cache?.get(entryHash, keyId);
    } catch (err) {
      deps.log.warn({ err, cache_entry: entryHash.slice(0, 12) }, 'cache read failed');
      return undefined;
    }
  }

  /**
   * `auto` is a showcase feature (PLAN-v2 G13): a `relay` key's model choice stays the one its
   * workflow made, so Relay runs never change tier on a classifier's call.
   */
  function resolveAlias(
    req: ChatRequest,
    key: VirtualKey,
    requestId: string,
    routed: { reason?: string },
  ): string {
    if (req.model !== AUTO_MODEL) return req.model;
    // A key that may use both tiers may let the router pick between them; the pack's seed keys
    // name only real aliases, so `auto` can't be required on the list (REQ-521).
    const allowed = key.allowedModels;
    const mayRoute =
      allowed.includes(AUTO_MODEL) || (allowed.includes('fast') && allowed.includes('smart'));
    if (key.policy.origin !== 'showcase' || !mayRoute) {
      throw new PrismError('model_not_allowed', `model ${AUTO_MODEL} is not allowed for this key`);
    }
    const route = routeAuto(req.messages);
    routed.reason = route.reason;
    // The decision and its features only: never the prompt.
    deps.log.info(
      {
        request_id: requestId,
        key_id: key.id,
        route_alias: route.alias,
        route_score: Number(route.score.toFixed(4)),
        route_reason: route.reason,
      },
      'auto route',
    );
    return route.alias;
  }

  async function run(
    req: ChatRequest,
    row: MutableRow,
    started: number,
    reservationId: string,
    routed: { reason?: string },
  ): Promise<ChatReply> {
    const key = await authenticate(req.apiKey);
    row.keyId = key.id;
    const alias = resolveAlias(req, key, row.id, routed);
    row.routeReason = routed.reason ?? null;
    const chain = chainFor(alias, deps.catalog?.routes);
    if (chain === undefined || !key.allowedModels.includes(alias)) {
      const asked = alias === req.model ? '' : ` (${req.model} chose it)`;
      throw new PrismError(
        'model_not_allowed',
        `model ${alias}${asked} is not allowed for this key`,
      );
    }
    const maxTokens = req.maxTokens ?? config.defaultMaxTokens;
    // Only a caller that opted in, and only deterministic calls: an answer at temperature above 0
    // is a sample, and serving it twice would hide that (REQ-280).
    const ttlMs = config.cacheTtlMs ?? 0;
    const cacheHash =
      deps.cache !== undefined &&
      ttlMs > 0 &&
      req.cacheAllowed === true &&
      req.body['temperature'] === 0
        ? cacheKey(key.id, alias, maxTokens, req.body)
        : undefined;
    if (cacheHash !== undefined) {
      row.cache = 'miss';
      const hit = await lookup(cacheHash, key.id);
      if (hit !== undefined) {
        row.provider = hit.provider;
        row.model = hit.model;
        row.promptTokens = hit.promptTokens;
        row.completionTokens = hit.completionTokens;
        row.cacheHit = true;
        row.cache = 'hit';
        return {
          status: 200,
          headers: prismHeaders({ provider: hit.provider, model: hit.model }, false, 0n, 'hit'),
          body: hit.body,
        };
      }
    }
    // Relay keys stay one pass whatever the row says: Relay owns their retries (REQ-128).
    const retries = key.policy.origin === 'showcase' ? key.policy.maxRetries : 0;
    // The caller's deadline, never longer than one full pass with its retries and waits, so a
    // huge header can't keep a hold alive past what the attempts could use.
    const fullPassMs =
      chain.length * ((1 + retries) * config.attemptTimeoutMs + retries * retryCapMs);
    const budgetMs = Math.min(req.deadlineMs ?? fullPassMs, fullPassMs);
    // Nothing would be started, so don't spend a rate slot or a hold on it (REQ-128).
    if (budgetMs < config.minAttemptMs) {
      throw new PrismError('deadline_exceeded', 'no time left for an attempt');
    }
    const hold = holdMicros(
      chain,
      estimatePromptTokens(req.messages),
      maxTokens,
      deps.catalog?.prices,
    );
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
      let attempt = 0;
      chain: for (const [i, target] of chain.entries()) {
        for (let tryNo = 0; tryNo <= retries; tryNo += 1) {
          let backoffMs = 0;
          if (tryNo > 0) {
            backoffMs = Math.floor(random() * Math.min(retryCapMs, retryBaseMs * 2 ** (tryNo - 1)));
            // A wait that leaves no room for the retry goes to the next target instead.
            if (budgetMs - (deps.now() - started) - backoffMs < config.minAttemptMs) break;
            await sleep(backoffMs);
          }
          const left = budgetMs - (deps.now() - started);
          // Whole milliseconds: the clock is fractional, and timers want integers.
          const timeoutMs = Math.floor(Math.min(config.attemptTimeoutMs, left));
          // An attempt that can't fit the caller's deadline isn't started (REQ-128).
          if (timeoutMs < config.minAttemptMs) break chain;
          attempt += 1;
          row.attempts += 1;
          const callStarted = deps.now();
          const result = await deps.upstream.call({ target, body, timeoutMs });
          deps.log.info(
            {
              request_id: reservationId,
              attempt,
              target_attempt: tryNo + 1,
              provider: target.provider,
              model: target.model,
              outcome: result.kind === 'ok' ? 'ok' : result.failure,
              upstream_status: result.kind === 'ok' ? 200 : result.status,
              latency_ms: Math.max(0, Math.round(deps.now() - callStarted)),
              backoff_ms: backoffMs,
            },
            'upstream attempt',
          );
          if (result.kind === 'ok') {
            const usage = result.usage;
            // No usable usage from the provider: charge the whole hold rather than nothing.
            charged =
              usage === undefined
                ? hold
                : costMicros(target.model, usage.prompt, usage.completion, deps.catalog?.prices);
            row.provider = target.provider;
            row.model = target.model;
            row.promptTokens = usage?.prompt ?? null;
            row.completionTokens = usage?.completion ?? null;
            row.costMicros = charged;
            row.fallback = i > 0;
            if (cacheHash !== undefined) {
              await store(
                {
                  entryHash: cacheHash,
                  keyId: key.id,
                  provider: target.provider,
                  model: target.model,
                  body: result.body,
                  promptTokens: usage?.prompt ?? null,
                  completionTokens: usage?.completion ?? null,
                },
                ttlMs,
              );
            }
            return {
              status: 200,
              headers: prismHeaders(target, i > 0, charged, 'miss'),
              body: result.body,
            };
          }
          row.provider = target.provider;
          row.model = target.model;
          row.fallback = i > 0;
          last = new PrismError(
            FAILURE_CODE[result.failure],
            `${target.provider}: ${result.message}`,
          );
          // A 4xx from upstream is the request's fault; the next target would refuse it too.
          if (!RETRYABLE.has(result.failure)) break chain;
        }
      }
      throw last;
    } finally {
      // A failed call costs nothing; either way the hold is released. A settle that throws is
      // tried once more, then logged, and the reply still goes back: the sweeper expires the
      // hold later and the call goes uncharged (D-237).
      try {
        let settled: boolean;
        let retried = false;
        try {
          settled = await deps.meter.settle(reservationId, charged);
        } catch {
          retried = true;
          settled = await deps.meter.settle(reservationId, charged);
        }
        // A first settle can commit and still lose its reply; the retry then finds no hold.
        // The reservation's own status tells that apart from a hold the sweeper took.
        if (
          settled ||
          (retried && (await deps.meter.reservationStatus(reservationId)) === 'settled')
        ) {
          row.chargeStatus = 'settled';
          // The meter caps the charge at the hold (SETTLE_USAGE); the log says what it took.
          row.chargedMicros = charged < hold ? charged : hold;
        } else {
          row.chargeStatus = 'expired';
          deps.log.warn(
            { reservation_id: reservationId },
            'late settle: reservation already expired',
          );
        }
      } catch (err) {
        row.chargeStatus = 'failed';
        deps.log.warn(
          { err, reservation_id: reservationId },
          'settle failed; the sweeper will expire the hold',
        );
      }
    }
  }
}

function prismHeaders(
  target: Target,
  fallback: boolean,
  cost: bigint,
  cache: 'hit' | 'miss',
): Record<string, string> {
  return {
    'x-prism-provider': target.provider,
    'x-prism-fallback': String(fallback),
    'x-prism-cost-usd': formatUsd(cost),
    // The Prism contract allows only hit or miss; anything not served from the cache is a miss.
    'x-prism-cache': cache,
  };
}

export type GatewayService = ReturnType<typeof createGatewayService>;
