import type pg from 'pg';
import type { CapturedBody, CaptureStore } from '../services/ports.js';

const SETTINGS = 'SELECT enabled, retention_days FROM prism.capture_settings';

const INSERT = `
INSERT INTO prism.request_bodies (request_id, messages, answer) VALUES ($1, $2, $3)
ON CONFLICT (request_id) DO NOTHING`;

// Retention is read when the purge runs, so shortening it takes effect on the next sweep; a
// missing settings row keeps the migration's 7 days rather than keeping bodies forever.
const PURGE_EXPIRED = `
WITH doomed AS (
  SELECT request_id FROM prism.request_bodies
  WHERE created_at < now() - make_interval(
    days => coalesce((SELECT retention_days FROM prism.capture_settings), 7))
  ORDER BY created_at, request_id
  LIMIT $1 FOR UPDATE SKIP LOCKED
)
DELETE FROM prism.request_bodies b USING doomed d WHERE b.request_id = d.request_id`;

// Request retention deletes oldest first, so a body whose log row is gone is no newer than the
// oldest live row (plus a call's length); the bound keeps this off the rest of the table.
const PURGE_ORPHANS = `
WITH doomed AS (
  SELECT b.request_id FROM prism.request_bodies b
  WHERE b.created_at < coalesce(
      (SELECT min(created_at) FROM prism.requests) + interval '1 hour', 'infinity')
    AND NOT EXISTS (SELECT 1 FROM prism.requests r WHERE r.id = b.request_id)
  ORDER BY b.created_at, b.request_id
  LIMIT $1 FOR UPDATE OF b SKIP LOCKED
)
DELETE FROM prism.request_bodies b USING doomed d WHERE b.request_id = d.request_id`;

export function createCaptureRepository(pool: pg.Pool): CaptureStore {
  return {
    async settings() {
      const res = await pool.query<{ enabled: boolean; retention_days: number }>(SETTINGS);
      const row = res.rows[0];
      // No row means the migration's default was removed by hand: treat it as off.
      return row === undefined
        ? { enabled: false, retentionDays: 7 }
        : { enabled: row.enabled, retentionDays: row.retention_days };
    },
    async write(body: CapturedBody) {
      await pool.query(INSERT, [body.requestId, JSON.stringify(body.messages), body.answer]);
    },
    async purge(limit) {
      const expired = (await pool.query(PURGE_EXPIRED, [limit])).rowCount ?? 0;
      if (expired >= limit) return expired;
      const orphans = (await pool.query(PURGE_ORPHANS, [limit - expired])).rowCount ?? 0;
      return expired + orphans;
    },
  };
}
