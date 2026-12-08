import { z } from 'zod';
import type {
  CacheOutcome,
  ChargeStatus,
  RequestCursor,
  RequestFinder,
  RequestSearch,
  StoredRequest,
  UsageGroupBy,
  UsageQuery,
  UsageSums,
} from '../domain/ports.js';

export type { RequestSearch, UsageQuery } from '../domain/ports.js';

/** One row of the admin search: names as the product uses them, never prompt or answer text. */
export interface RequestView {
  readonly id: string;
  readonly created_at: string;
  readonly key_id: string | null;
  /** The alias the caller asked for (REQ-415 routes later replace aliases). */
  readonly route: string | null;
  /** The upstream that answered or failed last. */
  readonly connection: string | null;
  readonly model: string | null;
  readonly status: number;
  readonly error_code: string | null;
  readonly prompt_tokens: number | null;
  readonly completion_tokens: number | null;
  /** Integer micro-dollars as a string, so no JSON number rounds it. */
  readonly cost_micros: string;
  readonly fallback: boolean;
  readonly cache_hit: boolean;
  readonly latency_ms: number;
  readonly trace_id: string | null;
  readonly otel_trace_id: string | null;
  /** From the call's `{run_id}:{step_seq}` key; null for a call that isn't a Relay step. */
  readonly run_id: string | null;
  readonly step_seq: number | null;
  /** REQ-529's columns, null on rows logged before them. */
  readonly cache: CacheOutcome | null;
  readonly route_reason: string | null;
  readonly attempts: number | null;
  /** What the budget was charged, as a string like cost_micros. */
  readonly charged_micros: string | null;
  readonly charge_status: ChargeStatus | null;
  /** Answered from the replay store with no upstream call (REQ-570); false on older rows. */
  readonly replayed: boolean;
}

export interface RequestPage {
  readonly requests: readonly RequestView[];
  readonly next_cursor: string | null;
}

/** Sums as the admin plane shows them (REQ-530). */
export interface UsageSumsView {
  readonly requests: number;
  readonly errors: number;
  readonly fallbacks: number;
  readonly cache_hits: number;
  readonly cache_lookups: number;
  /** Hits over lookups among calls that recorded the outcome; null with no lookups. */
  readonly cache_hit_rate: number | null;
  readonly prompt_tokens: string;
  readonly completion_tokens: string;
  readonly cost_micros: string;
  readonly charged_micros: string;
}

export interface UsageView {
  readonly from: string;
  readonly to: string;
  readonly group_by: UsageGroupBy;
  readonly groups: readonly (UsageSumsView & { readonly group: string | null })[];
  readonly totals: UsageSumsView;
  readonly truncated: boolean;
}

export interface RequestLogService {
  search(q: RequestSearch): Promise<RequestPage>;
  usage(q: UsageQuery): Promise<UsageView>;
}

function sumsView(s: UsageSums): UsageSumsView {
  return {
    requests: s.requests,
    errors: s.errors,
    fallbacks: s.fallbacks,
    cache_hits: s.cacheHits,
    cache_lookups: s.cacheLookups,
    cache_hit_rate: s.cacheLookups === 0 ? null : s.cacheLookupHits / s.cacheLookups,
    prompt_tokens: s.promptTokens,
    completion_tokens: s.completionTokens,
    cost_micros: s.costMicros,
    charged_micros: s.chargedMicros,
  };
}

// The worker's run ids (newRunId) and step numbers; anything else in the key links to no step.
export const RUN_ID = /^run_[A-Za-z0-9-]{1,64}$/;
const STEP_KEY = /^(run_[A-Za-z0-9-]{1,64}):([1-9]\d{0,9})$/;

const CursorShape = z.tuple([
  z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  z.string().min(1).max(100),
]);

export function encodeCursor(c: RequestCursor): string {
  return Buffer.from(JSON.stringify([c.at, c.id])).toString('base64url');
}

/** Undefined for a cursor this service didn't issue. */
export function decodeCursor(raw: string): RequestCursor | undefined {
  try {
    const parsed = CursorShape.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString()));
    return parsed.success ? { at: parsed.data[0], id: parsed.data[1] } : undefined;
  } catch {
    // Not base64url JSON at all: the same answer as a well-formed cursor of the wrong shape.
    return undefined;
  }
}

function toView(r: StoredRequest): RequestView {
  const step = r.idempotencyKey === null ? null : STEP_KEY.exec(r.idempotencyKey);
  return {
    id: r.id,
    created_at: r.createdAt,
    key_id: r.keyId,
    route: r.alias,
    connection: r.provider,
    model: r.model,
    status: r.status,
    error_code: r.errorCode,
    prompt_tokens: r.promptTokens,
    completion_tokens: r.completionTokens,
    cost_micros: r.costMicros,
    fallback: r.fallback,
    cache_hit: r.cacheHit,
    latency_ms: r.latencyMs,
    trace_id: r.traceId,
    otel_trace_id: r.otelTraceId,
    run_id: step?.[1] ?? null,
    step_seq: step?.[2] === undefined ? null : Number(step[2]),
    cache: r.cache,
    route_reason: r.routeReason,
    attempts: r.attempts,
    charged_micros: r.chargedMicros,
    charge_status: r.chargeStatus,
    replayed: r.replayed,
  };
}

/** The request log's read side (REQ-419): pages of rows, newest first. */
export function createRequestLogService(finder: RequestFinder): RequestLogService {
  return {
    async search(q) {
      // One row past the page says whether another page exists.
      const rows = await finder.search({ ...q, limit: q.limit + 1 });
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return {
        requests: page.map(toView),
        next_cursor:
          rows.length > q.limit && last !== undefined
            ? encodeCursor({ at: last.createdAt, id: last.id })
            : null,
      };
    },
    async usage(q) {
      const report = await finder.usage(q);
      return {
        from: q.from,
        to: q.to,
        group_by: q.groupBy,
        groups: report.groups.map((g) => ({ group: g.group, ...sumsView(g) })),
        totals: sumsView(report.totals),
        truncated: report.truncated,
      };
    },
  };
}
