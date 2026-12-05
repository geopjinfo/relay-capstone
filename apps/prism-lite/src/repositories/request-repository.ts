import type pg from 'pg';
import { PrismError } from '../domain/errors.js';
import type {
  CacheOutcome,
  ChargeStatus,
  RequestFinder,
  RequestLog,
  RequestSearch,
  StoredRequest,
} from '../services/ports.js';

const INSERT = `
INSERT INTO prism.requests (
  id, key_id, alias, provider, model, status, error_code, prompt_tokens, completion_tokens,
  cost_micros, fallback, latency_ms, idempotency_key, trace_id, otel_trace_id, cache_hit,
  cache, route_reason, attempts, charged_micros, charge_status
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
  $17, $18, $19, $20, $21)`;

// Content columns don't exist yet; this list is what search may ever return without capture.
const SELECT = `
SELECT id, key_id, alias, provider, model, status, error_code, prompt_tokens, completion_tokens,
  cost_micros::text AS cost_micros, fallback, latency_ms, idempotency_key, trace_id, otel_trace_id,
  cache_hit, cache, route_reason, attempts, charged_micros::text AS charged_micros, charge_status,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
FROM prism.requests`;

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
  created_at: string;
}

const isBadTime = (err: unknown): boolean =>
  typeof err === 'object' &&
  err !== null &&
  'code' in err &&
  (err.code === '22007' || err.code === '22008');

// LIKE treats `_` and `%` as wildcards, and every run id has a `_`.
const likePrefix = (s: string): string => `${s.replace(/[\\%_]/g, '\\$&')}:%`;

function whereOf(q: RequestSearch): { sql: string; args: unknown[] } {
  const args: unknown[] = [];
  const terms: string[] = [];
  const add = (term: (p: string) => string, value: unknown) => {
    args.push(value);
    terms.push(term(`$${String(args.length)}`));
  };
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
      ]);
    },
    async search(q) {
      const { sql, args } = whereOf(q);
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
  };
}
