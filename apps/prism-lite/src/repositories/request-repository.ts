import type pg from 'pg';
import { PrismError } from '../domain/errors.js';
import type {
  CacheOutcome,
  ChargeStatus,
  RequestFinder,
  RequestLog,
  RequestSearch,
  StoredRequest,
  UsageGroupBy,
  UsageSums,
} from '../domain/ports.js';

const INSERT = `
INSERT INTO prism.requests (
  id, key_id, alias, provider, model, status, error_code, prompt_tokens, completion_tokens,
  cost_micros, fallback, latency_ms, idempotency_key, trace_id, otel_trace_id, cache_hit,
  cache, route_reason, attempts, charged_micros, charge_status, workspace_id, replayed
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
  $17, $18, $19, $20, $21, $22, $23)`;

// Content columns don't exist yet; this list is what search may ever return without capture.
const SELECT = `
SELECT id, key_id, alias, provider, model, status, error_code, prompt_tokens, completion_tokens,
  cost_micros::text AS cost_micros, fallback, latency_ms, idempotency_key, trace_id, otel_trace_id,
  cache_hit, cache, route_reason, attempts, charged_micros::text AS charged_micros, charge_status,
  replayed, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
FROM prism.requests`;

/** The most groups one usage report lists; keys, models and providers are few in practice. */
export const USAGE_GROUP_LIMIT = 500;

// A fixed column per grouping, never text from the request.
const GROUP_COLUMN: Record<UsageGroupBy, string> = {
  key: 'key_id',
  model: 'model',
  provider: 'provider',
};

const SUMS = `
  count(*)::text AS requests,
  count(*) FILTER (WHERE status >= 400)::text AS errors,
  count(*) FILTER (WHERE fallback)::text AS fallbacks,
  count(*) FILTER (WHERE cache_hit)::text AS cache_hits,
  count(*) FILTER (WHERE cache IN ('hit', 'miss'))::text AS cache_lookups,
  count(*) FILTER (WHERE cache = 'hit')::text AS cache_lookup_hits,
  coalesce(sum(prompt_tokens), 0)::text AS prompt_tokens,
  coalesce(sum(completion_tokens), 0)::text AS completion_tokens,
  coalesce(sum(cost_micros), 0)::text AS cost_micros,
  coalesce(sum(charged_micros) FILTER (WHERE charge_status = 'settled'), 0)::text AS charged_micros`;

// The window reads requests_retention (created_at, id); the controller caps it at 92 days.
const WINDOW = `FROM prism.requests WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz`;

// One statement, so the totals and the groups come from the same snapshot. The grand total row
// (GROUPING = 1) sorts first, and an empty window still yields it with zero counts.
const usageSql = (groupBy: UsageGroupBy): string => {
  const col = GROUP_COLUMN[groupBy];
  return `
SELECT ${col} AS grp, GROUPING(${col}) AS is_total, ${SUMS}
${WINDOW}
GROUP BY GROUPING SETS ((${col}), ())
ORDER BY GROUPING(${col}) DESC, sum(cost_micros) DESC NULLS LAST, 1 NULLS LAST
LIMIT $3`;
};

// Counts are bigint in Postgres; read as text and made numbers here, exact far past any real log.
interface SumsRow {
  requests: string;
  errors: string;
  fallbacks: string;
  cache_hits: string;
  cache_lookups: string;
  cache_lookup_hits: string;
  prompt_tokens: string;
  completion_tokens: string;
  cost_micros: string;
  charged_micros: string;
}

const toSums = (r: SumsRow): UsageSums => ({
  requests: Number(r.requests),
  errors: Number(r.errors),
  fallbacks: Number(r.fallbacks),
  cacheHits: Number(r.cache_hits),
  cacheLookups: Number(r.cache_lookups),
  cacheLookupHits: Number(r.cache_lookup_hits),
  promptTokens: r.prompt_tokens,
  completionTokens: r.completion_tokens,
  costMicros: r.cost_micros,
  chargedMicros: r.charged_micros,
});

interface Row {
  id: string;
  key_id: string | null;
  alias: string | null;
  provider: string | null;
  model: string | null;
  status: number;
  error_code: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_micros: string;
  fallback: boolean;
  latency_ms: number;
  idempotency_key: string | null;
  trace_id: string | null;
  otel_trace_id: string | null;
  cache_hit: boolean;
  // The table's checks hold these to the listed values (0011_request_reconcile).
  cache: CacheOutcome | null;
  route_reason: string | null;
  attempts: number | null;
  charged_micros: string | null;
  charge_status: ChargeStatus | null;
  replayed: boolean;
  created_at: string;
}

const isBadTime = (err: unknown): boolean =>
  typeof err === 'object' &&
  err !== null &&
  'code' in err &&
  (err.code === '22007' || err.code === '22008');

// LIKE treats `_` and `%` as wildcards, and every run id has a `_`.
const likePrefix = (s: string): string => `${s.replace(/[\\%_]/g, '\\$&')}:%`;

export function whereOfRequestSearch(q: RequestSearch): { sql: string; args: unknown[] } {
  const args: unknown[] = [];
  const terms: string[] = [];
  const add = (term: (p: string) => string, value: unknown) => {
    args.push(value);
    terms.push(term(`$${String(args.length)}`));
  };
  if (q.workspaceId !== undefined) {
    add((p) => `coalesce(workspace_id, 'ws_default') = ${p}`, q.workspaceId);
  }
  if (q.from !== undefined) add((p) => `created_at >= ${p}::timestamptz`, q.from);
  if (q.to !== undefined) add((p) => `created_at < ${p}::timestamptz`, q.to);
  if (q.route !== undefined) add((p) => `alias = ${p}`, q.route);
  if (q.connection !== undefined) add((p) => `provider = ${p}`, q.connection);
  if (q.model !== undefined) add((p) => `model = ${p}`, q.model);
  if (q.status !== undefined) add((p) => `status = ${p}`, q.status);
  if (q.fallback !== undefined) add((p) => `fallback = ${p}`, q.fallback);
  if (q.traceId !== undefined) add((p) => `trace_id = ${p}`, q.traceId);
  if (q.runId !== undefined) {
    if (q.stepSeq !== undefined)
      add((p) => `idempotency_key = ${p}`, `${q.runId}:${String(q.stepSeq)}`);
    else add((p) => `idempotency_key LIKE ${p}`, likePrefix(q.runId));
  }
  if (q.cursor !== undefined) {
    args.push(q.cursor.at, q.cursor.id);
    const n = args.length;
    terms.push(`(created_at, id) < ($${String(n - 1)}::timestamptz, $${String(n)})`);
  }
  return { sql: terms.length === 0 ? '' : `WHERE ${terms.join(' AND ')}`, args };
}

const toStored = (r: Row): StoredRequest => ({
  id: r.id,
  createdAt: r.created_at,
  keyId: r.key_id,
  alias: r.alias,
  provider: r.provider,
  model: r.model,
  status: r.status,
  errorCode: r.error_code,
  promptTokens: r.prompt_tokens,
  completionTokens: r.completion_tokens,
  costMicros: r.cost_micros,
  fallback: r.fallback,
  latencyMs: r.latency_ms,
  idempotencyKey: r.idempotency_key,
  traceId: r.trace_id,
  otelTraceId: r.otel_trace_id,
  cacheHit: r.cache_hit,
  cache: r.cache,
  routeReason: r.route_reason,
  attempts: r.attempts,
  chargedMicros: r.charged_micros,
  chargeStatus: r.charge_status,
  replayed: r.replayed,
});

export function createRequestRepository(pool: pg.Pool): RequestLog & RequestFinder {
  return {
    async write(r) {
      await pool.query(INSERT, [
        r.id,
        r.keyId,
        r.alias,
        r.provider,
        r.model,
        r.status,
        r.errorCode,
        r.promptTokens,
        r.completionTokens,
        r.costMicros.toString(),
        r.fallback,
        r.latencyMs,
        r.idempotencyKey,
        r.traceId,
        r.otelTraceId,
        r.cacheHit,
        r.cache,
        r.routeReason,
        r.attempts,
        r.chargedMicros.toString(),
        r.chargeStatus,
        r.workspaceId,
        r.replayed,
      ]);
    },
    async search(q) {
      const { sql, args } = whereOfRequestSearch(q);
      args.push(q.limit);
      try {
        const res = await pool.query<Row>(
          `${SELECT} ${sql} ORDER BY created_at DESC, id DESC LIMIT $${String(args.length)}`,
          args,
        );
        return res.rows.map(toStored);
      } catch (err) {
        // A well-formed time Postgres can't hold (year 0, 30 February) is the caller's error.
        if (isBadTime(err))
          throw new PrismError('invalid_request', 'a time filter is not a real time');
        throw err;
      }
    },
    async usage(q) {
      try {
        const res = await pool.query<SumsRow & { grp: string | null; is_total: number }>(
          usageSql(q.groupBy),
          // The total row, the groups, and one more to tell a cut list.
          [q.from, q.to, USAGE_GROUP_LIMIT + 2],
        );
        const [total, ...grouped] = res.rows;
        if (total?.is_total !== 1) throw new Error('usage query returned no total row');
        return {
          groups: grouped.slice(0, USAGE_GROUP_LIMIT).map((r) => ({ group: r.grp, ...toSums(r) })),
          totals: toSums(total),
          truncated: grouped.length > USAGE_GROUP_LIMIT,
        };
      } catch (err) {
        if (isBadTime(err)) throw new PrismError('invalid_request', 'a time is not a real time');
        throw err;
      }
    },
  };
}
