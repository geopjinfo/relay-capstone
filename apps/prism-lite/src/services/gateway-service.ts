import { createHash } from 'node:crypto';
import { chainFor, type Target } from '../domain/aliases.js';
import { errorBody, PrismError, StreamFailure, type PrismErrorCode } from '../domain/errors.js';
import { ANY_ROUTE, hashKey, type KeyPolicy, type VirtualKey } from '../domain/keys.js';
import { AUTO_MODEL, routeAuto } from '../domain/router/router.js';
import {
  costMicros,
  estimatePromptTokens,
  formatUsd,
  holdMicros,
  reserveProviderPromptTokens,
} from '../domain/prices.js';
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
  StreamEvent,
  StreamingUpstream,
  Upstream,
  UpstreamFailure,
  UpstreamResult,
  UpstreamStreamResult,
} from '../domain/ports.js';
import type { RouteVersion } from '../provider-connection-dependencies.js';
import type { SemanticEntry } from '../domain/cache/semantic.js';
import type { SemanticCache, SemanticProbe } from './semantic-cache.js';
import type { CallOutcome, ConnectionHealth } from '../domain/connection-health.js';
import { missedRequirement } from '../domain/data-controls.js';
import { NO_TRACING, type GatewayTracer, type UpstreamSpan } from '../domain/tracing.js';
import type { ProviderConnections } from './provider-connections.js';
import { BYOK_KEY_ID, type ByokLeg, type ByokTargets } from './byok-targets.js';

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
  /** Relay's `x-relay-call-phase`: which of the step's calls this is (REQ-570). */
  readonly callPhase?: CallPhase;
  readonly traceId: string | undefined;
  readonly otelTraceId: string | undefined;
  /** The caller's `x-prism-cache: allow`: this call may be answered from the cache (REQ-280). */
  readonly cacheAllowed?: boolean;
  /**
   * The caller's `x-prism-cache-scope`: one key shared by many tenants (Relay's workers) keeps
   * each tenant's entries apart (REQ-422). Null when the header was malformed: no cache then.
   */
  readonly cacheScope?: string | null;
  /** `stream: true`, which only a key whose policy allows it may ask for (REQ-523). */
  readonly stream?: boolean;
  /** Aborts when the client goes away; a stream stops and settles then. */
  readonly signal?: AbortSignal;
  /** `x-prism-route-version`: serve this version of a workspace route, not the latest (REQ-415). */
  readonly routeVersion?: number;
  /**
   * `x-prism-provider-key`: the caller's own provider key, for this call only (REQ-653). Never
   * stored, logged, cached against or captured; only the byok key may send one.
   */
  readonly providerKey?: string;
}

/** Where a stream's SSE text goes; write resolves once the chunk is handed off. */
export interface StreamSink {
  write(chunk: string): Promise<void>;
  /** Drops the client: called when it stops reading, so its buffers and socket go too. */
  close(): void;
}

/** The client stopped reading: a write waited longer than the idle limit. */
class ClientStalled extends Error {}
class ClientLeft extends Error {}

export interface StreamPipe {
  /** Writes the stream, then settles and logs the call; resolves once all of that is done. */
  pipe(sink: StreamSink): Promise<void>;
}

export interface ChatReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  /** Set on a stream that opened: the body is written through it instead (REQ-523). */
  readonly stream?: StreamPipe;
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
  /** PRISM_ANSWER_REPLAY: a step's retry gets its finished answer back (REQ-570). Off by default. */
  readonly answerReplay?: boolean;
  /** Longest gap between a stream's events once the first is in (REQ-523). */
  readonly streamIdleMs?: number;
  /** Longest a whole stream may take. */
  readonly streamMaxMs?: number;
  /** Full-jitter backoff before a showcase key's retry n waits up to min(cap, base * 2^n) (REQ-522). */
  readonly retryBaseMs?: number;
  /** The longest wait between retries, however many came before. */
  readonly retryCapMs?: number;
}

const STREAM_IDLE_MS = 15_000;
const STREAM_MAX_MS = 300_000;
const DEFAULT_RETRY_BASE_MS = 200;
const DEFAULT_RETRY_CAP_MS = 2_000;
// Worth trying the same target again; a rejected request would be refused again.
const RETRYABLE: ReadonlySet<UpstreamFailure> = new Set(['rate_limited', 'unavailable', 'timeout']);

/** One place a call may go: a built-in target, a connection model or a route step. */
interface Leg {
  readonly target: Target;
  readonly upstream: Upstream;
  readonly timeoutMs: number;
  /** Off: a failure here ends the call instead of moving to the next leg (REQ-415). */
  readonly fallback: boolean;
  /** The step's place in its route, as saved; absent outside routes. */
  readonly step?: number;
}

export interface GatewayDeps {
  readonly keys: KeyStore;
  readonly meter: Meter;
  readonly upstream: Upstream;
  readonly connections?: Pick<ProviderConnections, 'resolve'>;
  /** A workspace's named routes (REQ-415); absent, a route name is just an unknown model. */
  readonly routes?: {
    find(workspaceId: string, alias: string, version?: number): Promise<RouteVersion | undefined>;
  };
  /** PRISM_EXTERNAL_KEYS: off, every external key reads as unknown (REQ-423). */
  readonly externalKeys?: boolean;
  /** Absent, no key can stream. */
  readonly streamer?: StreamingUpstream;
  readonly requests: RequestLog;
  readonly cache?: ResponseCache;
  /** The semantic cache (REQ-524); absent, no call is ever served from it. */
  readonly semantic?: SemanticCache;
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
  /** Workspace connections' health and breaker (REQ-421); absent, nothing is counted or skipped. */
  readonly health?: ConnectionHealth;
  /** Client spans per upstream attempt (REQ-425); absent, nothing is traced. */
  readonly tracer?: GatewayTracer;
  /** PRISM_BYOK_ALLOWLIST's targets (REQ-653); absent, no call may bring its own key. */
  readonly byok?: ByokTargets;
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

function cacheKey(
  keyId: string,
  alias: string,
  maxTokens: number,
  body: ChatBody,
  scope: string | undefined,
): string {
  // No scope keeps REQ-280's key, so entries stored before REQ-422 still match.
  const parts =
    scope === undefined
      ? { keyId, alias, maxTokens, body }
      : { keyId, alias, maxTokens, body, scope };
  return createHash('sha256').update(canonical(parts)).digest('hex');
}

/**
 * What a call says about its connection (REQ-421): a refusal made here, or a timeout the caller's
 * own deadline cut short, says nothing about the provider.
 */
function healthOutcome(result: UpstreamResult, clipped: boolean): CallOutcome {
  if (result.kind === 'ok') return 'ok';
  if (result.local === true) return 'neutral';
  if (result.failure === 'rejected') return 'refused';
  if (result.failure === 'timeout' && clipped) return 'neutral';
  return 'failed';
}

export type CallPhase = 'first' | 'repair';

/** How long a finished answer waits for its step's retry (REQ-570). */
export const REPLAY_TTL_MS = 24 * 60 * 60 * 1_000;

// The `replay` tag keeps these hashes apart from cache entries in the same table, and the phase
// keeps a repair call from ever getting the first call's answer back.
function replayKey(
  key: VirtualKey,
  stepKey: string,
  phase: CallPhase,
  alias: string,
  maxTokens: number,
  body: ChatBody,
): string {
  const scope = { replay: 1, keyId: key.id, workspaceId: key.workspaceId ?? null };
  return createHash('sha256')
    .update(canonical({ ...scope, stepKey, phase, alias, maxTokens, body }))
    .digest('hex');
}

// How long a read of the capture toggle is reused, so a call doesn't pay a query for it.
export const CAPTURE_CHECK_MS = 5_000;
const CAPTURE_CACHE_MAX = 1_000;
/** The workspace an unscoped key's calls are logged under (REQ-596). */
const DEFAULT_WORKSPACE = 'ws_default';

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

/**
 * Whether an answer may be kept by an exact-match cache write, on a route or a built-in alias
 * (REQ-422, D-1892, D-2961): it finished on its own (`stop`, not cut at `length` or filtered),
 * and its content parses as a JSON object or array when the call sent a `response_format` or came from a Relay run
 * key, whose ai steps always answer a JSON object with the schema in the prompt. The schema
 * itself isn't checked; the worker's repair handles that.
 */
function worthKeeping(answer: unknown, request: ChatBody, origin: KeyPolicy['origin']): boolean {
  if (typeof answer !== 'object' || answer === null || !('choices' in answer)) return false;
  const choices = answer.choices;
  if (!Array.isArray(choices)) return false;
  const first: unknown = choices[0];
  if (typeof first !== 'object' || first === null || !('finish_reason' in first)) return false;
  if (first.finish_reason !== 'stop') return false;
  if (request['response_format'] === undefined && origin !== 'relay') return true;
  const content = answerOf(answer);
  if (content === null) return false;
  try {
    const parsed: unknown = JSON.parse(content);
    // A bare string or number parses, but no ai step answers one.
    return typeof parsed === 'object' && parsed !== null;
  } catch {
    return false;
  }
}

/** The first choice's delta text in a stream chunk, or ''. */
function deltaText(data: Readonly<Record<string, unknown>>): string {
  const choices = data['choices'];
  if (!Array.isArray(choices)) return '';
  const first: unknown = choices[0];
  if (typeof first !== 'object' || first === null || !('delta' in first)) return '';
  const d = first.delta;
  if (typeof d !== 'object' || d === null || !('content' in d)) return '';
  return typeof d.content === 'string' ? d.content : '';
}

/** Whether a stream chunk's first choice carries a tool call, and its finish reason if set. */
function choiceShape(data: Readonly<Record<string, unknown>>): {
  readonly toolCall: boolean;
  readonly finishReason: string | null;
} {
  const choices = data['choices'];
  if (!Array.isArray(choices)) return { toolCall: false, finishReason: null };
  const first: unknown = choices[0];
  if (typeof first !== 'object' || first === null) return { toolCall: false, finishReason: null };
  const reason = 'finish_reason' in first ? first.finish_reason : null;
  const d = 'delta' in first ? first.delta : null;
  // Some providers send an empty or null tool_calls on every delta; only a real one counts.
  const toolCall =
    typeof d === 'object' &&
    d !== null &&
    (('tool_calls' in d && Array.isArray(d.tool_calls) && d.tool_calls.length > 0) ||
      ('function_call' in d && typeof d.function_call === 'object' && d.function_call !== null));
  return { toolCall, finishReason: typeof reason === 'string' ? reason : null };
}

/** What a streamed answer is stored as: the body a plain call would have returned. */
export type StreamedAnswer = Omit<SemanticEntry, 'promptHash' | 'embedding'>;

function completionOf(
  id: string,
  model: string,
  text: string,
  finishReason: string | null,
  usage: { prompt: number; completion: number } | undefined,
): Record<string, unknown> {
  return {
    id: `chatcmpl-${id}`,
    object: 'chat.completion',
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: finishReason ?? 'stop',
      },
    ],
    ...(usage === undefined
      ? {}
      : {
          usage: {
            prompt_tokens: usage.prompt,
            completion_tokens: usage.completion,
            total_tokens: usage.prompt + usage.completion,
          },
        }),
  };
}

/** A stored answer as one stream chunk: the whole message as the first choice's delta. */
function chunkOf(
  id: string,
  model: string,
  body: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const choices = body['choices'];
  const first: unknown = Array.isArray(choices) ? choices[0] : undefined;
  const message =
    typeof first === 'object' && first !== null && 'message' in first ? first.message : undefined;
  const reason =
    typeof first === 'object' && first !== null && 'finish_reason' in first
      ? first.finish_reason
      : null;
  const delta: Record<string, unknown> = { role: 'assistant' };
  if (typeof message === 'object' && message !== null) {
    if ('content' in message) delta['content'] = message.content;
    // A streamed tool call names its place in the list; a plain answer's doesn't.
    if ('tool_calls' in message && Array.isArray(message.tool_calls)) {
      delta['tool_calls'] = message.tool_calls.map((call: unknown, index) =>
        typeof call === 'object' && call !== null ? { index, ...call } : call,
      );
    }
  }
  return {
    id: `chatcmpl-${id}`,
    object: 'chat.completion.chunk',
    model,
    choices: [{ index: 0, delta, finish_reason: typeof reason === 'string' ? reason : 'stop' }],
  };
}

// Every line of a multi-line payload needs its own data: prefix, or the client loses all but
// the first; the client joins them back with newlines.
const sse = (data: string, event?: string): string =>
  `${event === undefined ? '' : `event: ${event}\n`}data: ${data.replaceAll(/\r\n|\r|\n/g, '\ndata: ')}\n\n`;

function errorReply(err: PrismError): ChatReply {
  return {
    status: err.status,
    headers:
      err.retryAfterSeconds === undefined ? {} : { 'retry-after': String(err.retryAfterSeconds) },
    body: errorBody(err),
  };
}

export function createGatewayService(config: GatewayConfig, deps: GatewayDeps) {
  const tracer = deps.tracer ?? NO_TRACING;
  const streamMaxMs = config.streamMaxMs ?? STREAM_MAX_MS;
  const streamIdleMs = config.streamIdleMs ?? STREAM_IDLE_MS;
  const retryBaseMs = config.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const retryCapMs = config.retryCapMs ?? DEFAULT_RETRY_CAP_MS;
  const random = deps.random ?? Math.random;
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));

  /** Undefined for a missing, unknown or disabled key, and for an external key with the flag off. */
  async function usableKey(apiKey: string | undefined): Promise<VirtualKey | undefined> {
    const key = apiKey === undefined ? undefined : await deps.keys.findByHash(hashKey(apiKey));
    if (key?.enabled !== true) return undefined;
    if (key.policy.origin === 'external' && deps.externalKeys !== true) return undefined;
    return key;
  }

  async function authenticate(apiKey: string | undefined): Promise<VirtualKey> {
    const key = await usableKey(apiKey);
    // A missing, unknown and disabled key look the same to the caller.
    if (key === undefined) throw new PrismError('invalid_api_key', 'invalid API key');
    return key;
  }

  const captureOn = new Map<string, { readonly value: boolean; readonly at: number }>();
  /** A failed read counts as off: capture stores content, so it must never start by accident. */
  async function capturing(workspaceId: string): Promise<boolean> {
    if (deps.capture === undefined) return false;
    const now = deps.now();
    const seen = captureOn.get(workspaceId);
    if (seen !== undefined && now - seen.at < CAPTURE_CHECK_MS) return seen.value;
    let value = false;
    try {
      value = (await deps.capture.settings(workspaceId)).enabled;
    } catch (err) {
      deps.log.warn(
        { err, workspace_id: workspaceId },
        'capture settings read failed; not capturing',
      );
    }
    // Workspaces come from keys, so the map is bounded by them; a full map starts over rather
    // than keep entries a sweep would have to walk.
    if (captureOn.size >= CAPTURE_CACHE_MAX && !captureOn.has(workspaceId)) captureOn.clear();
    captureOn.set(workspaceId, { value, at: now });
    return value;
  }

  /** Only an authenticated caller's call, after its log row: like the row, a loss is logged. */
  async function capture(row: RequestRow, req: ChatRequest, answer: string | null): Promise<void> {
    // An unscoped key's call belongs to the default workspace, as its log row does (REQ-596), and
    // each workspace's own switch decides, so one workspace can't turn on another's capture.
    if (row.keyId === null) return;
    const workspaceId = row.workspaceId ?? DEFAULT_WORKSPACE;
    // A caller's own key pays for the call, so its prompts are its own business (REQ-653).
    if (req.providerKey !== undefined || !(await capturing(workspaceId))) return;
    try {
      await deps.capture?.write({
        requestId: row.id,
        workspaceId,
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
    /**
     * `as` is a key the gateway already looked up for a call it makes itself (REQ-426); a
     * caller's call never passes one, so it always authenticates by its own key.
     */
    async chat(req: ChatRequest, as?: VirtualKey): Promise<ChatReply> {
      // As before REQ-523, a key that can't stream is turned away before any hold or log row.
      if (req.stream === true && !(await mayAsk(req.apiKey))) {
        return errorReply(
          new PrismError('invalid_request', 'streaming is not enabled for this key'),
        );
      }
      const started = deps.now();
      const id = deps.newId();
      const row: MutableRow = {
        id,
        keyId: null,
        workspaceId: null,
        alias: req.model,
        provider: null,
        model: null,
        status: 0,
        errorCode: null,
        promptTokens: null,
        completionTokens: null,
        costMicros: 0n,
        fallback: false,
        cache: 'bypass',
        routeReason: null,
        attempts: 0,
        chargedMicros: 0n,
        chargeStatus: 'none',
        latencyMs: 0,
        idempotencyKey: req.idempotencyKey ?? null,
        traceId: req.traceId ?? null,
        otelTraceId: req.otelTraceId ?? null,
        cacheHit: false,
        replayed: false,
      };
      const routed: { reason?: string } = {};
      let reply: ChatReply;
      try {
        reply = await run(req, row, started, id, routed, as);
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
        // A stream whose client left before the first byte isn't the provider's failure; a
        // refusal before any provider call (rate limit, bad key) keeps its own code. An aborted
        // attempt loop ends as deadline_exceeded, so that counts as the provider side too.
        const providerSide = err.code.startsWith('upstream_') || err.code === 'deadline_exceeded';
        row.errorCode =
          req.stream === true && req.signal?.aborted === true && providerSide
            ? 'client_closed'
            : err.code;
      }
      // Every reply after an `auto` decision names it, a refusal included, so a caller can see why.
      if (routed.reason !== undefined) {
        reply = { ...reply, headers: { ...reply.headers, 'x-prism-route-reason': routed.reason } };
      }
      // An open stream logs its own row once it ends.
      if (reply.stream !== undefined) return reply;
      row.status = reply.status;
      row.latencyMs = Math.max(0, Math.round(deps.now() - started));
      const answer = reply.status === 200 ? answerOf(reply.body) : null;
      if (await writeRow(row)) await capture(row, req, answer);
      return reply;
    },
  };

  /** False only for a known, enabled key that may not stream: anything else meets the 401. */
  async function mayAsk(apiKey: string | undefined): Promise<boolean> {
    const key = await usableKey(apiKey);
    if (key === undefined) return true;
    return canStream(key);
  }

  function canStream(key: VirtualKey): boolean {
    return key.workspaceId === undefined && key.policy.stream && deps.streamer !== undefined;
  }

  /**
   * Tried once more on a throw, then logged; the sweeper expires a hold that never settles.
   * A retry that finds nothing held reads the reservation: the first commit may have landed with
   * only its reply lost (REQ-529).
   */
  async function settle(
    row: MutableRow,
    reservationId: string,
    charged: bigint,
    hold: bigint,
    fullCost = false,
  ): Promise<void> {
    try {
      let settled: boolean;
      let retried = false;
      try {
        settled = await deps.meter.settle(reservationId, charged, fullCost);
      } catch (err) {
        deps.log.warn({ err, reservation_id: reservationId }, 'settle failed; retrying once');
        retried = true;
        settled = await deps.meter.settle(reservationId, charged, fullCost);
      }
      if (
        settled ||
        (retried && (await deps.meter.reservationStatus(reservationId)) === 'settled')
      ) {
        row.chargeStatus = 'settled';
        row.chargedMicros = fullCost || charged < hold ? charged : hold;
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
  async function store(
    entry: CachedReply,
    ttlMs: number,
    kind: 'cache' | 'replay' = 'cache',
  ): Promise<void> {
    try {
      await deps.cache?.put(entry, ttlMs);
    } catch (err) {
      deps.log.warn({ err, cache_entry: entry.entryHash.slice(0, 12) }, `${kind} write failed`);
    }
  }

  /** A failed read is a miss: the cache is an optimisation and must never turn into an outage. */
  async function lookup(
    entryHash: string,
    keyId: string,
    kind: 'cache' | 'replay' = 'cache',
  ): Promise<CachedReply | undefined> {
    try {
      return await deps.cache?.get(entryHash, keyId);
    } catch (err) {
      deps.log.warn({ err, cache_entry: entryHash.slice(0, 12) }, `${kind} read failed`);
      return undefined;
    }
  }

  /**
   * The target a byok call names, with the caller's key bound to it (REQ-653). A provider key
   * from any other key is refused, so a stolen key header can't ride on a Relay key's budget.
   */
  function byokLeg(req: ChatRequest, key: VirtualKey): ByokLeg | undefined {
    if (req.providerKey === undefined) return undefined;
    if (deps.byok === undefined || key.id !== BYOK_KEY_ID) {
      throw new PrismError('invalid_request', 'x-prism-provider-key is not accepted for this key');
    }
    if (req.stream === true) {
      throw new PrismError('invalid_request', 'streaming is not enabled for this key');
    }
    const leg = deps.byok.resolve(req.model, req.providerKey);
    if (leg === undefined) {
      throw new PrismError('model_not_allowed', `model ${req.model} is not allowed for this key`);
    }
    return leg;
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
    as: VirtualKey | undefined,
  ): Promise<ChatReply> {
    const key = as ?? (await authenticate(req.apiKey));
    row.keyId = key.id;
    // Before any throw below, so a refused call's row is still the key's workspace's.
    const workspaceId = key.workspaceId;
    row.workspaceId = workspaceId ?? null;
    // Checked again here: the key's policy may have changed since chat()'s first look.
    if (req.stream === true && !canStream(key)) {
      throw new PrismError('invalid_request', 'streaming is not enabled for this key');
    }
    const byok = byokLeg(req, key);
    const alias =
      workspaceId === undefined && byok === undefined
        ? resolveAlias(req, key, row.id, routed)
        : req.model;
    row.routeReason = routed.reason ?? null;
    const schema = req.body['response_format'];
    const isRoute = workspaceId !== undefined && !alias.includes('/');
    // A run key names no routes itself: it may call any route of its own workspace (REQ-416).
    // A byok call's list is the allowlist, which byokLeg already checked.
    const allowed =
      byok !== undefined ||
      key.allowedModels.includes(alias) ||
      (isRoute && key.allowedModels.includes(ANY_ROUTE));
    if (req.routeVersion !== undefined && !isRoute) {
      throw new PrismError('invalid_request', 'x-prism-route-version applies only to a route name');
    }
    let legs: readonly Leg[] | undefined;
    let routeVersion: number | undefined;
    // A workspace route's own opt-in (REQ-422 part three); workspace models without a route stay out.
    let routeCache = false;
    if (byok !== undefined) {
      if (schema !== undefined && !byok.structuredOutput) {
        throw new PrismError(
          'invalid_request',
          `model ${alias} does not support structured output`,
        );
      }
      // One pass on the caller's key: no failover to a target it didn't pick.
      legs = [
        {
          target: byok.target,
          upstream: byok.upstream,
          timeoutMs: config.attemptTimeoutMs,
          fallback: false,
        },
      ];
    } else if (workspaceId === undefined) {
      legs = chainFor(alias, deps.catalog?.routes)?.map((target) => ({
        target,
        upstream: deps.upstream,
        timeoutMs: config.attemptTimeoutMs,
        fallback: true,
      }));
    } else if (allowed && isRoute) {
      const route = await deps.routes?.find(workspaceId, alias, req.routeVersion);
      // Retiring stops pinned callers too: an old version is never retired itself.
      const latest =
        req.routeVersion === undefined ? route : await deps.routes?.find(workspaceId, alias);
      if (route === undefined || route.retired || latest === undefined || latest.retired) {
        const which = req.routeVersion === undefined ? '' : ` version ${String(req.routeVersion)}`;
        throw new PrismError('model_not_allowed', `route ${alias}${which} is not live`);
      }
      routeVersion = route.version;
      // A version saved with cache and zero retention before the save check (D-1893) keeps nothing.
      routeCache = route.cache === true && route.requires?.zeroRetention !== true;
      legs = await routeLegs(workspaceId, route, schema !== undefined, reservationId);
      if (legs.length === 0) {
        throw new PrismError('upstream_unavailable', `route ${alias} has no usable step`);
      }
    } else if (allowed) {
      const selected = await deps.connections?.resolve(workspaceId, alias);
      // Structured output is the operator's word about one workspace model (REQ-414): a model
      // not marked for it is refused before anything is held or sent.
      if (selected !== undefined && schema !== undefined && !selected.structuredOutput) {
        throw new PrismError(
          'invalid_request',
          `model ${alias} does not support structured output`,
        );
      }
      legs =
        selected === undefined
          ? undefined
          : [
              {
                target: selected.target,
                upstream: selected,
                timeoutMs: config.attemptTimeoutMs,
                fallback: true,
              },
            ];
    }
    if (legs === undefined || !allowed) {
      const asked = alias === req.model ? '' : ` (${req.model} chose it)`;
      throw new PrismError(
        'model_not_allowed',
        `model ${alias}${asked} is not allowed for this key`,
      );
    }
    // A built-in alias never has structured output (REQ-414).
    if (schema !== undefined && workspaceId === undefined && byok === undefined) {
      throw new PrismError('invalid_request', `model ${alias} does not support structured output`);
    }
    const chain = legs.map((l) => l.target);
    // A byok target is priced and held like a workspace connection, and never cached.
    const viaConnection = workspaceId !== undefined || byok !== undefined;
    const maxTokens = req.maxTokens ?? config.defaultMaxTokens;
    // Only a caller that opted in, and only deterministic calls: an answer at temperature above 0
    // is a sample, and serving it twice would hide that (REQ-280).
    const ttlMs = config.cacheTtlMs ?? 0;
    const cacheHash =
      (!viaConnection || routeCache) &&
      deps.cache !== undefined &&
      ttlMs > 0 &&
      req.cacheAllowed === true &&
      // Relay's repair call asks about an answer that failed its schema: never serve it the
      // stored answer, nor store its own under the first call's key (REQ-422).
      req.callPhase !== 'repair' &&
      req.cacheScope !== null &&
      req.stream !== true &&
      req.body['temperature'] === 0
        ? cacheKey(
            key.id,
            // The version is in the key, so a route's new steps never get its old answers.
            routeVersion === undefined ? alias : `${alias}@${String(routeVersion)}`,
            maxTokens,
            req.body,
            req.cacheScope,
          )
        : undefined;
    // A step's own finished answer, before the cache: workspace keys take part too (REQ-570).
    const replayHash =
      byok === undefined &&
      config.answerReplay === true &&
      deps.cache !== undefined &&
      req.stream !== true &&
      req.idempotencyKey !== undefined &&
      req.callPhase !== undefined
        ? replayKey(key, req.idempotencyKey, req.callPhase, alias, maxTokens, req.body)
        : undefined;
    if (replayHash !== undefined) {
      const stored = await lookup(replayHash, key.id, 'replay');
      if (stored !== undefined) {
        row.provider = stored.provider;
        row.model = stored.model;
        row.promptTokens = stored.promptTokens;
        row.completionTokens = stored.completionTokens;
        row.replayed = true;
        deps.log.info(
          { request_id: reservationId, idempotency_key: req.idempotencyKey, phase: req.callPhase },
          'answer replayed',
        );
        return {
          status: 200,
          headers: {
            ...prismHeaders({ provider: stored.provider, model: stored.model }, false, 0n, 'miss'),
            'x-prism-replay': 'true',
            // The version that answered, not the newest: the step's log should name its route.
            ...(stored.routeVersion === undefined
              ? {}
              : { 'x-prism-route-version': String(stored.routeVersion) }),
          },
          body: stored.body,
        };
      }
    }
    if (cacheHash !== undefined) {
      row.cache = 'miss';
      const stored = await lookup(cacheHash, key.id);
      // A route's step the operator has since disabled or re-tagged out of its requirements is
      // skipped on a call, so its stored answers are too (REQ-420, REQ-422).
      const hit =
        stored !== undefined &&
        (routeVersion === undefined ||
          chain.some((t) => t.provider === stored.provider && t.model === stored.model))
          ? stored
          : undefined;
      if (hit !== undefined) {
        row.provider = hit.provider;
        row.model = hit.model;
        row.promptTokens = hit.promptTokens;
        row.completionTokens = hit.completionTokens;
        row.cacheHit = true;
        row.cache = 'hit';
        return {
          status: 200,
          headers: {
            ...prismHeaders({ provider: hit.provider, model: hit.model }, false, 0n, 'hit'),
            ...(routeVersion === undefined
              ? {}
              : { 'x-prism-route-version': String(routeVersion) }),
          },
          body: hit.body,
        };
      }
    }
    // Showcase keys that opted in only, never Relay traffic (REQ-524), and only deterministic
    // calls, as for the exact-match cache. Streamed calls take part: a hit is replayed as SSE.
    const semanticQuery =
      deps.semantic !== undefined &&
      ttlMs > 0 &&
      !viaConnection &&
      key.policy.origin === 'showcase' &&
      key.policy.semanticCache &&
      req.body['temperature'] === 0
        ? deps.semantic.query({
            keyId: key.id,
            alias,
            maxTokens,
            messages: req.messages,
            body: req.body,
          })
        : undefined;
    let semanticProbe: SemanticProbe | undefined;
    // Relay keys stay one pass whatever the row says: Relay owns their retries (REQ-128).
    const retries =
      workspaceId === undefined && key.policy.origin === 'showcase' ? key.policy.maxRetries : 0;
    // The caller's deadline, never longer than one full pass with its retries and waits, so a
    // huge header can't keep a hold alive past what the attempts could use.
    const fullPassMs = legs.reduce(
      (ms, leg) => ms + (1 + retries) * leg.timeoutMs + retries * retryCapMs,
      0,
    );
    const budgetMs = Math.min(req.deadlineMs ?? fullPassMs, fullPassMs);
    // Nothing would be started, so don't spend a rate slot or a hold on it (REQ-128).
    if (budgetMs < config.minAttemptMs) {
      throw new PrismError('deadline_exceeded', 'no time left for an attempt');
    }
    const hold = holdMicros(
      chain,
      !viaConnection
        ? estimatePromptTokens(req.messages)
        : reserveProviderPromptTokens(
            schema === undefined
              ? req.messages
              : [...req.messages, { content: JSON.stringify(schema) }],
          ),
      maxTokens,
      deps.catalog?.prices,
    );
    const admission = await deps.meter.admit({
      key,
      reservationId,
      holdMicros: hold,
      holdForMs: budgetMs + (req.stream === true ? streamMaxMs : 0) + config.holdGraceMs,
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
    let handedOver = false;
    try {
      // After admission, so a key out of requests or budget is refused before any embedding; a
      // hit settles its hold at 0 in the finally below.
      if (deps.semantic !== undefined && semanticQuery !== undefined) {
        row.cache = 'miss';
        const found = await deps.semantic.find(semanticQuery, reservationId);
        semanticProbe = found.probe;
        if (found.hit !== undefined) {
          const hit = found.hit.entry;
          row.provider = hit.provider;
          row.model = hit.model;
          row.promptTokens = hit.promptTokens;
          row.completionTokens = hit.completionTokens;
          row.cacheHit = true;
          row.cache = 'hit';
          const headers = prismHeaders(
            { provider: hit.provider, model: hit.model },
            false,
            0n,
            'hit',
          );
          // A streamed hit is written as SSE; it holds nothing, so the finally settles it at 0 now.
          return req.stream === true
            ? {
                status: 200,
                headers,
                body: undefined,
                stream: { pipe: (sink) => replay(req, row, hit, sink, started) },
              }
            : { status: 200, headers, body: hit.body };
        }
      }
      const body = { ...req.body, max_tokens: maxTokens };
      if (req.stream === true) {
        const probe = semanticProbe;
        const keep =
          probe === undefined || deps.semantic === undefined
            ? undefined
            : (answer: StreamedAnswer) => deps.semantic?.keep(probe, answer, ttlMs);
        const reply = await openStream(
          req,
          row,
          chain,
          body,
          budgetMs,
          started,
          hold,
          retries,
          keep,
        );
        handedOver = reply.stream !== undefined;
        return reply;
      }
      let last: PrismError = new PrismError('deadline_exceeded', 'no time left for an attempt');
      let failedForReal = false;
      let attempt = 0;
      chain: for (const [i, leg] of legs.entries()) {
        const target = leg.target;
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
          const timeoutMs = Math.floor(Math.min(leg.timeoutMs, left));
          // An attempt that can't fit the caller's deadline isn't started (REQ-128).
          if (timeoutMs < config.minAttemptMs) break chain;
          // Asked right before the call, so a trial it hands out is always made (REQ-421).
          const admission =
            workspaceId === undefined
              ? undefined
              : deps.health?.allow(workspaceId, target.provider, timeoutMs);
          if (admission === 'open') {
            // The log row names the step it skipped, so the request log finds it by connection,
            // unless an earlier step really failed: then the row keeps the step the error is from.
            if (!failedForReal) {
              row.provider = target.provider;
              row.model = target.model;
              row.fallback = i > 0;
            }
            deps.log.info(
              {
                request_id: reservationId,
                provider: target.provider,
                model: target.model,
                reason: 'circuit_open',
                ...(routeVersion === undefined
                  ? {}
                  : { route: alias, route_version: routeVersion, route_step: leg.step }),
              },
              'route step skipped',
            );
            tracer.skipped(target, 'circuit_open');
            // A real failure earlier in the chain says more than a skip does.
            if (!failedForReal) {
              last = new PrismError(
                'upstream_unavailable',
                `${target.provider}: skipped while it cools down after repeated failures`,
              );
            }
            continue chain;
          }
          attempt += 1;
          row.attempts += 1;
          const callStarted = deps.now();
          const span = tracer.upstream({
            target,
            connection: workspaceId !== undefined,
            attempt,
            stream: false,
            maxTokens,
            ...(routeVersion === undefined ? {} : { routeStep: leg.step }),
          });
          const result = await ended(span, leg.upstream.call({ target, body, timeoutMs }));
          span.end(
            result.kind === 'ok'
              ? {
                  outcome: 'ok',
                  status: 200,
                  ...(result.usage === undefined ? {} : { usage: result.usage }),
                }
              : { outcome: result.failure, status: result.status },
          );
          if (workspaceId !== undefined)
            deps.health?.record(
              workspaceId,
              target.provider,
              healthOutcome(result, timeoutMs < leg.timeoutMs),
              deps.now() - callStarted,
              admission === 'trial',
            );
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
              ...(routeVersion === undefined
                ? {}
                : { route: alias, route_version: routeVersion, route_step: leg.step }),
            },
            'upstream attempt',
          );
          if (result.kind === 'ok') {
            const usage = result.usage;
            // No usable usage from the provider: charge the whole hold rather than nothing.
            charged =
              usage === undefined
                ? hold
                : costMicros(
                    target.model,
                    usage.prompt,
                    usage.completion,
                    deps.catalog?.prices,
                    target.price,
                  );
            row.provider = target.provider;
            row.model = target.model;
            row.promptTokens = usage?.prompt ?? null;
            row.completionTokens = usage?.completion ?? null;
            row.costMicros = charged;
            row.fallback = i > 0;
            const answer = {
              keyId: key.id,
              provider: target.provider,
              model: target.model,
              body: result.body,
              promptTokens: usage?.prompt ?? null,
              completionTokens: usage?.completion ?? null,
            };
            // Both writes at once, so a gateway with both on doesn't pay two round trips here.
            await Promise.all([
              replayHash === undefined
                ? undefined
                : store(
                    {
                      ...answer,
                      entryHash: replayHash,
                      ...(routeVersion === undefined ? {} : { routeVersion }),
                    },
                    REPLAY_TTL_MS,
                    'replay',
                  ),
              cacheHash === undefined || !worthKeeping(result.body, req.body, key.policy.origin)
                ? undefined
                : store({ ...answer, entryHash: cacheHash }, ttlMs),
              semanticProbe === undefined
                ? undefined
                : deps.semantic?.keep(semanticProbe, answer, ttlMs),
            ]);
            return {
              status: 200,
              headers: {
                ...prismHeaders(target, i > 0, charged, 'miss'),
                ...(routeVersion === undefined
                  ? {}
                  : { 'x-prism-route-version': String(routeVersion) }),
              },
              body: result.body,
            };
          }
          row.provider = target.provider;
          row.model = target.model;
          row.fallback = i > 0;
          failedForReal = true;
          last = new PrismError(
            FAILURE_CODE[result.failure],
            `${target.provider}: ${result.message}`,
          );
          // A 4xx from upstream is the request's fault; the next target would refuse it too.
          if (!RETRYABLE.has(result.failure)) break chain;
        }
        if (!leg.fallback) break;
      }
      throw last;
    } finally {
      // A failed call costs nothing; either way the hold is released (D-237). An open stream
      // settles when it ends instead.
      if (!handedOver) await settle(row, reservationId, charged, hold, viaConnection);
    }
  }

  /** A route's steps that can take a call now; the rest are skipped and logged (REQ-415). */
  async function routeLegs(
    workspaceId: string,
    route: RouteVersion,
    structured: boolean,
    reservationId: string,
  ): Promise<Leg[]> {
    const legs: Leg[] = [];
    for (const [index, step] of route.steps.entries()) {
      const selected = await deps.connections?.resolve(
        workspaceId,
        `${step.connectionId}/${step.model}`,
      );
      // The allowlist may have changed since the route was saved, so the requirement is checked
      // again on every call (REQ-420).
      const skipped =
        selected === undefined
          ? 'unavailable'
          : structured && !selected.structuredOutput
            ? 'no_structured_output'
            : missedRequirement(selected.dataControls, route.requires) !== undefined
              ? 'data_controls'
              : undefined;
      if (selected === undefined || skipped !== undefined) {
        deps.log.info(
          {
            request_id: reservationId,
            route: route.alias,
            route_version: route.version,
            route_step: index,
            reason: skipped,
          },
          'route step skipped',
        );
        tracer.skipped(
          { provider: step.connectionId, model: step.model },
          skipped ?? 'unavailable',
        );
        continue;
      }
      legs.push({
        target: selected.target,
        upstream: selected,
        timeoutMs: step.timeoutMs,
        fallback: step.fallback,
        step: index,
      });
      // Nothing after a step with fallback off can run, so it mustn't count toward the hold.
      if (!step.fallback) break;
    }
    return legs;
  }

  /** Tries each target until one opens; failover stops once a stream has its first event. */
  async function openStream(
    req: ChatRequest,
    row: MutableRow,
    chain: readonly Target[],
    body: ChatBody,
    budgetMs: number,
    started: number,
    hold: bigint,
    retries: number,
    keep?: (answer: StreamedAnswer) => Promise<void> | undefined,
  ): Promise<ChatReply> {
    const streamer = deps.streamer;
    if (streamer === undefined) throw new PrismError('invalid_request', 'streaming is off');
    // The chat route always passes its disconnect signal; only a direct service call omits it.
    const signal = req.signal ?? new AbortController().signal;
    let last: PrismError = new PrismError('deadline_exceeded', 'no time left for an attempt');
    // A showcase key retries a target before the first byte as a plain call would (REQ-522);
    // once a stream has opened nothing is retried.
    chain: for (const [i, target] of chain.entries()) {
      for (let tryNo = 0; tryNo <= retries; tryNo += 1) {
        if (tryNo > 0) {
          const backoffMs = Math.floor(
            random() * Math.min(retryCapMs, retryBaseMs * 2 ** (tryNo - 1)),
          );
          if (budgetMs - (deps.now() - started) - backoffMs < config.minAttemptMs) break;
          await sleep(backoffMs);
        }
        const timeoutMs = Math.floor(
          Math.min(config.attemptTimeoutMs, budgetMs - (deps.now() - started)),
        );
        if (timeoutMs < config.minAttemptMs || signal.aborted) break chain;
        row.attempts += 1;
        const span = tracer.upstream({
          target,
          connection: false,
          attempt: row.attempts,
          stream: true,
          maxTokens: typeof body['max_tokens'] === 'number' ? body['max_tokens'] : 0,
        });
        const result: UpstreamStreamResult = await ended(
          span,
          streamer.stream({
            target,
            body,
            timeoutMs,
            idleMs: streamIdleMs,
            maxMs: streamMaxMs,
            signal,
          }),
        );
        span.end(
          result.kind === 'open'
            ? { outcome: 'open', status: 200 }
            : { outcome: result.failure, status: result.status },
        );
        row.provider = target.provider;
        row.model = target.model;
        row.fallback = i > 0;
        if (result.kind === 'open') {
          return {
            status: 200,
            // The final cost isn't known yet: the header carries the most it can be.
            headers: prismHeaders(target, i > 0, hold, 'miss'),
            body: undefined,
            stream: {
              pipe: (sink) => pump(req, row, target, result, sink, signal, started, hold, keep),
            },
          };
        }
        last = new PrismError(
          FAILURE_CODE[result.failure],
          `${target.provider}: ${result.message}`,
        );
        if (!RETRYABLE.has(result.failure)) break chain;
      }
    }
    throw last;
  }

  /** Writes the stream through, then settles and logs it exactly once however it ended. */
  async function pump(
    req: ChatRequest,
    row: MutableRow,
    target: Target,
    open: Extract<UpstreamStreamResult, { kind: 'open' }>,
    sink: StreamSink,
    signal: AbortSignal,
    started: number,
    hold: bigint,
    keep?: (answer: StreamedAnswer) => Promise<void> | undefined,
  ): Promise<void> {
    let text = '';
    // Only a plain text answer can be stored and replayed; a tool call's deltas are not kept.
    const seen: { toolCall: boolean; finishReason: string | null } = {
      toolCall: false,
      finishReason: null,
    };
    let usage: { prompt: number; completion: number } | undefined;
    let errorCode: string | null = null;
    let surface: unknown;
    let stalled = false;
    let finished = false;
    // Read through a call: the signal can flip during any write.
    const gone = () => signal.aborted;
    const take = (e: StreamEvent) => {
      text += deltaText(e.data);
      const shape = choiceShape(e.data);
      if (shape.toolCall) seen.toolCall = true;
      if (shape.finishReason !== null) seen.finishReason = shape.finishReason;
      const u = e.data['usage'];
      if (typeof u === 'object' && u !== null && 'prompt_tokens' in u && 'completion_tokens' in u) {
        const p = u.prompt_tokens;
        const c = u.completion_tokens;
        if (
          Number.isSafeInteger(p) &&
          Number.isSafeInteger(c) &&
          Number(p) >= 0 &&
          Number(c) >= 0
        ) {
          usage = { prompt: Number(p), completion: Number(c) };
        }
      }
    };
    const send = sender(sink);
    const errorEvent = async (code: string, message: string) => {
      try {
        await send(sse(JSON.stringify({ error: { code, message } }), 'error'));
      } catch (err) {
        // A client that stopped reading must still be dropped; any other write failure is moot.
        if (err instanceof ClientStalled) stalled = true;
      }
    };
    const onAbort = () => {
      open.cancel();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    let charged = hold;
    try {
      take(open.first);
      await send(sse(open.first.raw));
      for await (const e of open.rest) {
        if (signal.aborted) break;
        take(e);
        await send(sse(e.raw));
      }
      charged = costOf(target, req, usage, text, hold);
      if (signal.aborted) {
        errorCode = 'client_closed';
      } else {
        await send(
          sse(
            JSON.stringify({
              prompt_tokens: usage?.prompt ?? estimatePromptTokens(req.messages),
              completion_tokens: usage?.completion ?? estimatePromptTokens([{ content: text }]),
              cost_usd: formatUsd(charged),
              estimated: usage === undefined,
            }),
            'prism.usage',
          ),
        );
        await send(sse('[DONE]'));
        // The route's sink resolves quietly once the client has gone; the signal says so.
        finished = !gone();
        if (!finished) errorCode = 'client_closed';
      }
    } catch (err) {
      charged = costOf(target, req, usage, text, hold);
      if (signal.aborted) {
        errorCode = 'client_closed';
      } else if (err instanceof ClientStalled) {
        errorCode = 'client_stalled';
        stalled = true;
      } else if (err instanceof StreamFailure) {
        const code = FAILURE_CODE[err.failure];
        errorCode = code;
        await errorEvent(code, `${target.provider}: ${err.message}`);
      } else {
        // A gateway bug: the call is still settled and logged, then the error goes to the route.
        errorCode = 'internal';
        surface = err;
        await errorEvent('internal', 'internal error');
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      open.cancel();
      try {
        await settle(row, row.id, charged, hold);
        row.status = 200;
        row.errorCode = errorCode;
        // A client that left is the route's to mark; anything else broke the stream (REQ-425).
        if (errorCode !== null && errorCode !== 'client_closed') tracer.streamFailed(errorCode);
        row.promptTokens = usage?.prompt ?? null;
        row.completionTokens = usage?.completion ?? null;
        row.costMicros = charged;
        row.latencyMs = Math.max(0, Math.round(deps.now() - started));
        if (await writeRow(row)) await capture(row, req, text);
      } finally {
        // Last, so a throwing close can't skip the settle or the log row, and guarded; a settle or
        // log write that throws still lets the stalled socket close.
        if (stalled) {
          try {
            sink.close();
          } catch (err) {
            deps.log.warn({ err, request_id: row.id }, 'closing a stalled stream failed');
          }
        }
      }
    }
    if (surface !== undefined) {
      throw surface instanceof Error ? surface : new Error('stream failed', { cause: surface });
    }
    if (finished && keep !== undefined && !seen.toolCall && text !== '') {
      // Stored as the answer a plain call would have had, so either kind of call can hit it.
      // Not awaited: the write logs its own failure, and the response mustn't wait on it.
      void keep({
        provider: target.provider,
        model: target.model,
        body: completionOf(row.id, target.model, text, seen.finishReason, usage),
        promptTokens: usage?.prompt ?? null,
        completionTokens: usage?.completion ?? null,
      });
    }
  }

  /**
   * Writes to a stream's client. A client that stays connected but stops reading would hold the
   * stream, and its charge, open forever; each write gets the idle limit.
   */
  function sender(sink: StreamSink): (chunk: string) => Promise<void> {
    return async (chunk) => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          sink.write(chunk),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new ClientStalled());
            }, streamIdleMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
  }

  /** A semantic cache hit written as a stream: one chunk, the usage at no cost, then done (REQ-524). */
  async function replay(
    req: ChatRequest,
    row: MutableRow,
    hit: SemanticEntry,
    sink: StreamSink,
    started: number,
  ): Promise<void> {
    const write = sender(sink);
    const left = () => req.signal?.aborted === true;
    // The route's sink resolves quietly once the client has gone, so the signal is checked first.
    const send = async (chunk: string) => {
      if (left()) throw new ClientLeft();
      await write(chunk);
    };
    let errorCode: string | null = null;
    try {
      await send(sse(JSON.stringify(chunkOf(row.id, hit.model, hit.body))));
      await send(
        sse(
          JSON.stringify({
            prompt_tokens: hit.promptTokens ?? estimatePromptTokens(req.messages),
            completion_tokens:
              hit.completionTokens ?? estimatePromptTokens([{ content: answerOf(hit.body) ?? '' }]),
            cost_usd: formatUsd(0n),
            estimated: hit.promptTokens === null || hit.completionTokens === null,
          }),
          'prism.usage',
        ),
      );
      await send(sse('[DONE]'));
      if (left()) errorCode = 'client_closed';
    } catch (err) {
      if (err instanceof ClientLeft || left()) errorCode = 'client_closed';
      else if (err instanceof ClientStalled) {
        errorCode = 'client_stalled';
        sink.close();
      } else {
        // A gateway bug: the row records it, then the error goes to the route, as in pump.
        errorCode = 'internal';
        throw err;
      }
    } finally {
      row.status = 200;
      row.errorCode = errorCode;
      row.latencyMs = Math.max(0, Math.round(deps.now() - started));
      if (await writeRow(row)) await capture(row, req, answerOf(hit.body));
    }
  }

  /** The provider's usage when it came; otherwise an estimate from what streamed, never past the hold. */
  function costOf(
    target: Target,
    req: ChatRequest,
    usage: { prompt: number; completion: number } | undefined,
    text: string,
    hold: bigint,
  ): bigint {
    const c =
      usage === undefined
        ? costMicros(
            target.model,
            estimatePromptTokens(req.messages),
            estimatePromptTokens([{ content: text }]),
            deps.catalog?.prices,
          )
        : costMicros(target.model, usage.prompt, usage.completion, deps.catalog?.prices);
    return c < hold ? c : hold;
  }
}

/** A call that throws instead of answering still closes its span, as a bug, before rethrowing. */
async function ended<T>(span: UpstreamSpan, call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (err) {
    span.end({ outcome: 'internal' });
    throw err;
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
