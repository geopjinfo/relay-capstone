import { createHash } from 'node:crypto';
import type pg from 'pg';

/**
 * The mock GitHub's ledger in Postgres (REQ-574, D-1717). Each answered request is one row, and a
 * request with an Idempotency-Key reserves the key in the same transaction that stores its
 * answer: a repeat waits for the first to commit, then gets the stored answer. A crash before the
 * commit leaves nothing, so the retry runs once; a crash after it leaves the answer to replay.
 * Migration 0209 makes the demo-only schema and the relay_demo_mock role that can use it, so the
 * controller connects as a login that owns nothing and can't reach Relay's tables (#1274); 0211
 * lets that role delete only rows past the 24-hour key lifetime, so an answer is never rewritten.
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

/** Stops the controller at start when the ledger is missing or its login can't use it. */
export async function checkMockLedger(pool: Queryable): Promise<void> {
  const res = await pool
    .query<{ found: boolean; usable: boolean | null }>(
      `SELECT t IS NOT NULL AS found,
              has_table_privilege(t, 'SELECT') AND has_table_privilege(t, 'INSERT')
                AND has_table_privilege(t, 'DELETE') AS usable
         FROM (SELECT to_regclass('demo_mock.github_calls') AS t) AS ledger`,
    )
    .catch((err: unknown) => {
      // A login without schema USAGE fails inside to_regclass; say which role fixes it.
      if (err instanceof Error && 'code' in err && err.code === '42501')
        throw new Error(
          `the ledger login can't use schema demo_mock (${err.message}): make it a member of relay_demo_mock`,
          { cause: err },
        );
      throw err;
    });
  const row = res.rows[0];
  if (row?.found !== true)
    throw new Error(
      'demo_mock.github_calls is missing: apply migration 0209 before starting the controller',
    );
  if (row.usable !== true)
    throw new Error(
      'the ledger login lacks SELECT, INSERT or DELETE on demo_mock.github_calls: make it a member of relay_demo_mock',
    );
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
