import type pg from 'pg';
import type { Admission, Meter } from '../services/ports.js';

// Budget, rate limit and sweeper in Postgres. Every statement here is read by hand (D-237).

// The rate row for this minute: insert at 1, or add 1 only while under the limit. The row lock
// serialises callers on one key, so the count can't pass the limit (REQ-124).
const RATE = `
INSERT INTO prism.rate (key_id, minute, count)
VALUES ($1, date_trunc('minute', now()), 1)
ON CONFLICT (key_id, minute) DO UPDATE SET count = prism.rate.count + 1
WHERE prism.rate.count < $2
RETURNING count`;

// Whole seconds until this minute's window closes, at least 1.
const RETRY_AFTER = `
SELECT ceil(60 - extract(epoch FROM now() - date_trunc('minute', now())))::int AS seconds`;

// The month row is created on first use (addons.md section 3). Months are UTC.
const USAGE_ROW = `
INSERT INTO prism.usage (key_id, month)
VALUES ($1, (date_trunc('month', now() AT TIME ZONE 'UTC'))::date)
ON CONFLICT (key_id, month) DO NOTHING`;

// The reservation: one guarded UPDATE on the authenticated key id. 0 rows means the hold
// doesn't fit the budget or the key is disabled (REQ-123).
const RESERVE = `
UPDATE prism.usage u
SET reserved_micros = u.reserved_micros + $2
FROM prism.keys k
WHERE u.key_id = $1
  AND u.month = (date_trunc('month', now() AT TIME ZONE 'UTC'))::date
  AND k.id = u.key_id
  AND k.enabled
  AND u.spent_micros + u.reserved_micros + $2 <= k.monthly_budget_micros
RETURNING u.month::text AS month`;

const HOLD = `
INSERT INTO prism.reservations (id, key_id, month, hold_micros, status, expires_at)
VALUES ($1, $2, $3::date, $4, 'held', now() + make_interval(secs => $5::double precision / 1000))`;

// Settle only a held reservation, so it can't race the sweeper; the charge is capped at the
// hold, the most the budget check let this call spend.
const SETTLE_RESERVATION = `
UPDATE prism.reservations
SET status = 'settled', settled_at = now()
WHERE id = $1 AND status = 'held'
RETURNING key_id, month::text AS month, hold_micros::text AS hold_micros`;

const SETTLE_USAGE = `
UPDATE prism.usage
SET spent_micros = spent_micros + LEAST($3::bigint, $4::bigint),
    reserved_micros = reserved_micros - $4::bigint
WHERE key_id = $1 AND month = $2::date`;

// One sweeper at a time takes this lock; rows a settle holds are skipped, not waited on.
const SWEEP_LOCK = `SELECT pg_try_advisory_xact_lock(hashtext('prism-sweeper')) AS locked`;

// Rate rows only matter for the current minute; the sweeper drops old ones as it goes. Admit
// only touches this minute's row, so deleting old ones after the usage lock can't deadlock.
const PRUNE_RATE = `DELETE FROM prism.rate WHERE minute < now() - interval '10 minutes'`;

// Expire held reservations past their expiry and release their holds, in one statement. An
// expired hold costs nothing: the call's outcome is unknown (D-237).
const SWEEP = `
WITH expired AS (
  SELECT id FROM prism.reservations
  WHERE status = 'held' AND expires_at < now()
  ORDER BY expires_at
  LIMIT $1
  FOR UPDATE SKIP LOCKED
), marked AS (
  UPDATE prism.reservations r
  SET status = 'expired', settled_at = now()
  FROM expired e
  WHERE r.id = e.id
  RETURNING r.key_id, r.month, r.hold_micros
), totals AS (
  SELECT key_id, month, sum(hold_micros)::bigint AS hold FROM marked GROUP BY key_id, month
), released AS (
  UPDATE prism.usage u
  SET reserved_micros = u.reserved_micros - t.hold
  FROM totals t
  WHERE u.key_id = t.key_id AND u.month = t.month
  RETURNING 1
)
SELECT (SELECT count(*) FROM marked)::int AS expired`;

async function inTransaction<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  // A client whose ROLLBACK failed may be broken; releasing it with the error makes pg drop it.
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackErr: unknown) => {
      broken = rollbackErr instanceof Error ? rollbackErr : new Error('rollback failed');
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

// Thrown inside the transaction so a refusal rolls back; caught just outside it.
class Rollback extends Error {
  constructor(readonly admission: Admission) {
    super(admission.kind);
    this.name = 'Rollback';
  }
}

export interface MeterRepository extends Meter {
  /** Expires up to `limit` dead holds; 0 when another sweeper holds the lock. */
  sweep(limit: number): Promise<number>;
}

export function createMeterRepository(pool: pg.Pool): MeterRepository {
  return {
    async admit({ key, reservationId, holdMicros, holdForMs }) {
      try {
        return await inTransaction(pool, async (c) => {
          const rate = await c.query<{ count: number }>(RATE, [key.id, key.rpmLimit]);
          if (rate.rowCount === 0) {
            // From the database clock, the one the minute window uses.
            const left = await c.query<{ seconds: number }>(RETRY_AFTER);
            const seconds = Math.min(60, Math.max(1, left.rows[0]?.seconds ?? 60));
            throw new Rollback({ kind: 'rate_limited', retryAfterSeconds: seconds });
          }
          await c.query(USAGE_ROW, [key.id]);
          const reserved = await c.query<{ month: string }>(RESERVE, [
            key.id,
            holdMicros.toString(),
          ]);
          const month = reserved.rows[0]?.month;
          if (month === undefined) throw new Rollback({ kind: 'budget_exhausted' });
          await c.query(HOLD, [reservationId, key.id, month, holdMicros.toString(), holdForMs]);
          return { kind: 'admitted', reservationId };
        });
      } catch (err) {
        // A refused call rolls back its rate count too, so only admitted calls count.
        if (err instanceof Rollback) return err.admission;
        throw err;
      }
    },

    settle(reservationId, actualMicros) {
      return inTransaction(pool, async (c) => {
        const held = await c.query<{ key_id: string; month: string; hold_micros: string }>(
          SETTLE_RESERVATION,
          [reservationId],
        );
        const r = held.rows[0];
        if (r === undefined) return false;
        await c.query(SETTLE_USAGE, [r.key_id, r.month, actualMicros.toString(), r.hold_micros]);
        return true;
      });
    },

    sweep(limit) {
      return inTransaction(pool, async (c) => {
        const lock = await c.query<{ locked: boolean }>(SWEEP_LOCK);
        if (lock.rows[0]?.locked !== true) return 0;
        const res = await c.query<{ expired: number }>(SWEEP, [limit]);
        await c.query(PRUNE_RATE);
        return res.rows[0]?.expired ?? 0;
      });
    },
  };
}
