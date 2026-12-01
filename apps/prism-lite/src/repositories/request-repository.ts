import type pg from 'pg';
import type { RequestLog } from '../services/ports.js';

const INSERT = `
INSERT INTO prism.requests (
  id, key_id, alias, provider, model, status, error_code, prompt_tokens, completion_tokens,
  cost_micros, fallback, latency_ms, idempotency_key, trace_id, otel_trace_id, cache_hit
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`;

export function createRequestRepository(pool: pg.Pool): RequestLog {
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
      ]);
    },
  };
}
