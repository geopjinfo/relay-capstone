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

// Lock before reading the status. A late provider settlement can still post its cost, with
// no hold left to release if the sweeper won the race.
const SETTLE_RESERVATION = `
WITH eligible AS (
  SELECT id, status FROM prism.reservations
  WHERE id = $1 AND (status = 'held' OR ($2::boolean AND status = 'expired'))
  FOR UPDATE
)
UPDATE prism.reservations AS r
SET status = 'settled', settled_at = now()
FROM eligible
WHERE r.id = eligible.id
RETURNING r.key_id, r.month::text AS month, r.hold_micros::text AS hold_micros,
  (CASE WHEN eligible.status = 'held' THEN r.hold_micros ELSE 0 END)::text AS release_micros`;

const RESERVATION_STATUS = `SELECT status FROM prism.reservations WHERE id = $1`;

const SETTLE_USAGE = `
UPDATE prism.usage
SET spent_micros = spent_micros + $3::bigint,
    reserved_micros = reserved_micros - $4::bigint
WHERE key_id = $1 AND month = $2::date`;

// One sweeper at a time takes this lock; rows a settle holds are skipped, not waited on.
const SWEEP_LOCK = `SELECT pg_try_advisory_xact_lock(hashtext('prism-sweeper')) AS locked`;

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

    settle(reservationId, actualMicros, fullCost = false) {
      return inTransaction(pool, async (c) => {
        const held = await c.query<{
          key_id: string;
          month: string;
          hold_micros: string;
          release_micros: string;
        }>(SETTLE_RESERVATION, [reservationId, fullCost && actualMicros > 0n]);
        const r = held.rows[0];
        if (r === undefined) return false;
        const hold = BigInt(r.hold_micros);
        const charge = fullCost || actualMicros < hold ? actualMicros : hold;
        await c.query(SETTLE_USAGE, [r.key_id, r.month, charge.toString(), r.release_micros]);
        return true;
      });
    },

    async reservationStatus(reservationId) {
      const res = await pool.query<{ status: string }>(RESERVATION_STATUS, [reservationId]);
      return res.rows[0]?.status;
    },

    sweep(limit) {
      return inTransaction(pool, async (c) => {
        const lock = await c.query<{ locked: boolean }>(SWEEP_LOCK);
        if (lock.rows[0]?.locked !== true) return 0;
        const res = await c.query<{ expired: number }>(SWEEP, [limit]);
        return res.rows[0]?.expired ?? 0;
      });
    },
  };
}
