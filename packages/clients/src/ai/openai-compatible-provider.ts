import {
  classifyHttpStatus,
  ROUTE_VERSION_HEADER,
  UpstreamError,
  type AiProvider,
  type AiRequest,
  type AiResponse,
} from '@relay/engine';
import type { Dispatcher } from 'undici';
import { z } from 'zod';
import { exchange } from '../http/exchange.js';

/** Deadline header Prism-lite reads to bound its own attempts; others ignore it (REQ-064, D-086). */
export const DEADLINE_HEADER = 'x-prism-timeout-ms';
// Left for the response to travel back, so a gateway never spends the whole budget upstream.
const DEADLINE_MARGIN_MS = 250;

/**
 * The values AI_REASONING_EFFORT may take (REQ-288, D-590). The worker's config, eval:nl and
 * eval:publish all read this one list, so they agree on what is valid (D-1920).
 */
export const REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface OpenAiCompatibleConfig {
  /** AI_BASE_URL, up to and including `/v1`. */
  readonly baseUrl: string;
  /** AI_API_KEY; sent only as the bearer token, never logged or put in an error. */
  readonly apiKey: string;
  /** UPSTREAM_MAX_RESPONSE_BYTES. */
  readonly maxResponseBytes: number;
  readonly dispatcher?: Dispatcher;
  /**
   * RELAY_AI_STRUCTURED_OUTPUT (REQ-428): send a request's output schema as `response_format`.
   * Off, the body is exactly v1's, which the graded profile depends on.
   */
  readonly structuredOutput?: boolean;
  /**
   * RELAY_AI_GATEWAY (REQ-419): send the request's step key as `Idempotency-Key` and its trace id
   * as `X-Relay-Trace-Id`, so the gateway's log links each call to its step. Off, the headers are v1's.
   */
  readonly stepHeaders?: boolean;
  /** AI_PROVIDER_ROUTING (REQ-288): OpenRouter's `provider` object, sent only when set. */
  readonly routing?: Readonly<Record<string, unknown>>;
  /**
   * AI_REASONING_EFFORT (REQ-288, D-590): sent as `reasoning_effort` only when set, and then the
   * token limit goes as `max_completion_tokens` instead of `max_tokens` (D-2310).
   */
  readonly reasoningEffort?: ReasoningEffort;
  /** AI_SEED (REQ-288): sent as `seed` only when set; best effort upstream. */
  readonly seed?: number;
  /**
   * Sent on every call of this instance, after the provider's own; for a gateway header such
   * as the caller's own provider key (REQ-653). Never logged here.
   */
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

type JsonSchema = Readonly<Record<string, unknown>>;

const isList = (v: unknown): v is readonly unknown[] => Array.isArray(v);

const isSchema = (v: unknown): v is JsonSchema =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// Keywords OpenAI's strict mode takes whatever their value. Anything else (maxLength, oneOf,
// format and pattern, whose values it only partly supports, ...) makes the schema non-strict
// rather than risk a 400 on every call.
const STRICT_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'anyOf',
  '$defs',
  '$ref',
  'description',
  'title',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
]);

function typesOf(schema: JsonSchema): readonly unknown[] {
  const t = schema['type'];
  return isList(t) ? t : t === undefined ? [] : [t];
}

function strictNode(node: unknown): boolean {
  // Boolean subschemas and untyped "any value" nodes have no strict form.
  if (!isSchema(node)) return false;
  if (!Object.keys(node).every((k) => STRICT_KEYWORDS.has(k))) return false;
  const types = typesOf(node);
  const shaped = types.length > 0 || ['enum', 'const', 'anyOf', '$ref'].some((k) => k in node);
  if (!shaped) return false;
  if (types.includes('object') || 'properties' in node) {
    const props = isSchema(node['properties']) ? node['properties'] : {};
    const required = isList(node['required']) ? node['required'] : [];
    if (node['additionalProperties'] !== false) return false;
    if (!Object.keys(props).every((k) => required.includes(k))) return false;
    if (!Object.values(props).every(strictNode)) return false;
  }
  if ('items' in node && !strictNode(node['items'])) return false;
  const anyOf = node['anyOf'];
  if (anyOf !== undefined && !(isList(anyOf) && anyOf.length > 0 && anyOf.every(strictNode))) {
    return false;
  }
  const defs = node['$defs'];
  if (defs !== undefined && !(isSchema(defs) && Object.values(defs).every(strictNode)))
    return false;
  return true;
}

/**
 * Whether OpenAI's strict mode would take the schema as written: an object root (not anyOf),
 * only documented keywords, and every object closed with all its properties required. It fails
 * closed: a schema it isn't sure of goes out with strict false, never rewritten, so the model
 * sees the same schema Ajv checks.
 */
export function strictCompatible(schema: JsonSchema): boolean {
  const root = schema['type'];
  return root === 'object' && strictNode(schema);
}

function responseFormat(schema: JsonSchema): Record<string, unknown> {
  return {
    type: 'json_schema',
    json_schema: { name: 'relay_output', schema, strict: strictCompatible(schema) },
  };
}

// Only the fields Relay reads; anything else a provider adds is ignored.
const completionSchema = z.object({
  model: z.string().min(1),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullable() }),
        finish_reason: z.string().nullable(),
      }),
    )
    .min(1),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
  }),
});

const errorBodySchema = z.object({ error: z.object({ message: z.string() }) });

// OpenRouter can answer 200 with only an error in the body when the upstream failed (REQ-288).
const errorOn200Schema = z.object({
  // Loose on purpose: a failure report in an odd shape is still a failure, not a bad completion.
  error: z.object({ code: z.unknown().optional(), message: z.unknown().optional() }),
});

// Read beside the completion, never required: only OpenRouter sends them.
const extrasSchema = z.object({
  provider: z.string().min(1).max(100).optional().catch(undefined),
  usage: z
    .object({ cost: z.number().nonnegative().optional().catch(undefined) })
    .optional()
    .catch(undefined),
});

function providerMessage(body: unknown): string {
  const parsed = errorBodySchema.safeParse(body);
  return parsed.success ? `: ${parsed.data.error.message.slice(0, 200)}` : '';
}

/** A plain decimal, never exponent notation (5e-7), so the cost ledger can parse it as one. */
function decimal(n: number): string {
  const fixed = n.toFixed(12);
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
}

function stepHeaders(req: AiRequest): Record<string, string> {
  return {
    ...(req.stepKey === undefined ? {} : { 'idempotency-key': req.stepKey }),
    // Only with the step key: a phase alone names no step to replay (REQ-570).
    ...(req.stepKey === undefined || req.callPhase === undefined
      ? {}
      : { 'x-relay-call-phase': req.callPhase }),
    ...(req.traceId === undefined ? {} : { 'x-relay-trace-id': req.traceId }),
    // Never on a repair, even if asked: its answer must be new. Never without a scope, so one
    // workspace can't read another's entries. A routed call asks too; the gateway serves it only
    // when the route version opted in as well (REQ-422).
    ...(req.cacheAllowed === true && req.callPhase !== 'repair' && req.cacheScope !== undefined
      ? { 'x-prism-cache': 'allow', 'x-prism-cache-scope': req.cacheScope }
      : {}),
  };
}

function gatewayMeta(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => k.startsWith('x-prism-')));
}

/**
 * The AiProvider for `mock`, `direct` and `prism` (D-010): one POST to `/chat/completions`.
 * Errors take the REQ-054 class, so 401 and 404 are permanent and 429 and 5xx transient (REQ-064).
 * The provider owns the call's timer, from the request's deadline, and sends what's left of it.
 */
export class OpenAiCompatibleProvider implements AiProvider {
  private readonly url: string;

  constructor(private readonly config: OpenAiCompatibleConfig) {
    this.url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  }

  async complete(req: AiRequest, signal: AbortSignal): Promise<AiResponse> {
    const res = await exchange(
      {
        method: 'POST',
        url: this.url,
        headers: {
          // A routed call goes with the workspace's run key, never the worker's own (REQ-416).
          authorization: `Bearer ${req.route === undefined ? this.config.apiKey : req.route.apiKey}`,
          // The timer starts with this call, so all of the deadline is still left as it goes out.
          [DEADLINE_HEADER]: String(Math.max(0, req.deadlineMs - DEADLINE_MARGIN_MS)),
          ...(this.config.stepHeaders === true ? stepHeaders(req) : {}),
          ...(req.route?.version === undefined
            ? {}
            : { [ROUTE_VERSION_HEADER]: String(req.route.version) }),
          ...this.config.extraHeaders,
        },
        json: {
          model: req.route === undefined ? req.model : req.route.name,
          messages: req.messages,
          temperature: req.temperature,
          // A reasoning effort means a reasoning model, which OpenAI refuses max_tokens for (D-2310).
          ...(this.config.reasoningEffort === undefined
            ? { max_tokens: req.maxTokens }
            : { max_completion_tokens: req.maxTokens }),
          ...(this.config.routing === undefined ? {} : { provider: this.config.routing }),
          ...(this.config.reasoningEffort === undefined
            ? {}
            : { reasoning_effort: this.config.reasoningEffort }),
          ...(this.config.seed === undefined ? {} : { seed: this.config.seed }),
          ...(this.config.structuredOutput === true && req.outputSchema !== undefined
            ? { response_format: responseFormat(req.outputSchema) }
            : {}),
        },
      },
      {
        timeoutMs: req.deadlineMs,
        maxResponseBytes: this.config.maxResponseBytes,
        signal,
        dispatcher: this.config.dispatcher,
      },
    );
    if (res.status < 200 || res.status > 299) {
      throw new UpstreamError(
        'upstream_http',
        classifyHttpStatus(res.status),
        `model provider answered ${String(res.status)}${providerMessage(res.body)}`,
        { status: res.status, body: res.body },
      );
    }
    if (res.tooLarge) {
      throw new UpstreamError(
        'response_too_large',
        'permanent',
        `model reply is over ${String(this.config.maxResponseBytes)} bytes`,
        { status: res.status },
      );
    }
    const failed = errorOn200Schema.safeParse(res.body);
    if (failed.success && !completionSchema.safeParse(res.body).success) {
      const { code, message } = failed.data.error;
      const status = typeof code === 'number' && Number.isInteger(code) ? code : undefined;
      const label = typeof code === 'number' || typeof code === 'string' ? String(code) : 'no code';
      const text = typeof message === 'string' ? message.slice(0, 200) : 'no message';
      throw new UpstreamError(
        // The upstream behind the router answered with this status, so it is reported as one.
        'upstream_http',
        // A numeric code is an HTTP status; anything else is an upstream hiccup worth a retry.
        status === undefined ? 'transient' : classifyHttpStatus(status),
        `model provider answered 200 with an error (${label.slice(0, 40)}): ${text}`,
        status === undefined ? {} : { status },
      );
    }
    const parsed = completionSchema.safeParse(res.body);
    const choice = parsed.success ? parsed.data.choices[0] : undefined;
    if (!parsed.success || choice === undefined) {
      throw new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        'model provider sent a completion without model, choices or usage',
        { status: res.status },
      );
    }
    const extras = extrasSchema.safeParse(res.body);
    const meta: Record<string, string> = {
      ...gatewayMeta(res.headers),
      ...(extras.success && extras.data.provider !== undefined
        ? { upstream_provider: extras.data.provider }
        : {}),
      ...(extras.success && extras.data.usage?.cost !== undefined
        ? { usage_cost_usd: decimal(extras.data.usage.cost) }
        : {}),
    };
    return {
      text: choice.message.content ?? '',
      usage: {
        prompt: parsed.data.usage.prompt_tokens,
        completion: parsed.data.usage.completion_tokens,
      },
      model: parsed.data.model,
      // A null finish_reason still lands in the trace, as text a reader can see.
      finishReason: choice.finish_reason ?? 'unknown',
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    };
  }
}
