import { createHash } from 'node:crypto';
import type pg from 'pg';

/**
 * The mock GitHub's ledger in Postgres (REQ-574, D-1717). Each answered request is one row, and a
 * request with an Idempotency-Key reserves the key in the same transaction that stores its
 * answer: a repeat waits for the first to commit, then gets the stored answer. A crash before the
 * commit leaves nothing, so the retry runs once; a crash after it leaves the answer to replay.
 * The schema is the controller's own and demo-only; no Relay migration knows it.
 */
export interface LedgerEntry {
  readonly idempotencyKey: string | undefined;
  readonly method: string;
  readonly path: string;
  readonly request: unknown;
  readonly status: number;
  readonly body: unknown;
  readonly sample: string;
}

export type LedgerResult =
  | { readonly kind: 'stored' }
  | { readonly kind: 'replayed'; readonly status: number; readonly body: unknown }
  | { readonly kind: 'key_reused' };

export interface MockLedger {
  record(entry: LedgerEntry): Promise<LedgerResult>;
}

type Queryable = Pick<pg.Pool, 'query'>;

// One advisory lock key for the DDL, so two controllers starting together don't race on it.
const DDL_LOCK = 574_001;

export async function ensureMockLedger(pool: Queryable): Promise<void> {
  // One simple query with several statements runs as one transaction, so the lock covers the DDL.
  await pool.query(`
    SELECT pg_advisory_xact_lock(${String(DDL_LOCK)});
    CREATE SCHEMA IF NOT EXISTS demo_mock;
    CREATE TABLE IF NOT EXISTS demo_mock.github_calls (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      idempotency_key text UNIQUE,
      method text NOT NULL,
      path text NOT NULL,
      request_hash text NOT NULL,
      status integer NOT NULL,
      body jsonb,
      sample text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

/** Stable across key order, so a client that reorders fields still matches its first request. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (typeof v === 'object' && v !== null)
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical(Reflect.get(v, k))]),
    );
  return v;
}

export function requestHash(method: string, path: string, request: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify([method, path, canonical(request)]))
    .digest('hex');
}

export function pgMockLedger(pool: Queryable): MockLedger {
  return {
    async record(e) {
      const hash = requestHash(e.method, e.path, e.request);
      const body = e.body === undefined ? null : JSON.stringify(e.body);
      // ON CONFLICT DO NOTHING waits on an uncommitted row with the same key, so of fifty
      // concurrent repeats exactly one inserts and the rest read its committed answer.
      const inserted = await pool.query(
        `INSERT INTO demo_mock.github_calls
           (idempotency_key, method, path, request_hash, status, body, sample)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id`,
        [e.idempotencyKey ?? null, e.method, e.path, hash, e.status, body, e.sample],
      );
      if (inserted.rowCount === 1) return { kind: 'stored' };
      const prior = await pool.query<{ request_hash: string; status: number; body: unknown }>(
        `SELECT request_hash, status, body FROM demo_mock.github_calls WHERE idempotency_key = $1`,
        [e.idempotencyKey ?? null],
      );
      const row = prior.rows[0];
      if (row === undefined) throw new Error('idempotency key conflicted but no row holds it');
      if (row.request_hash !== hash) return { kind: 'key_reused' };
      return { kind: 'replayed', status: row.status, body: row.body };
    },
  };
}

/** Drops rows past the key's lifetime; a repeat after that runs again, as Stripe's keys do. */
export async function pruneMockLedger(pool: Queryable, hours: number): Promise<number> {
  const res = await pool.query(
    `DELETE FROM demo_mock.github_calls WHERE created_at < now() - make_interval(hours => $1)`,
    [hours],
  );
  return res.rowCount ?? 0;
}
