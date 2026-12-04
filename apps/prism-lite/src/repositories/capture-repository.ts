import type pg from 'pg';
import type { CapturedBody, CaptureStore } from '../services/ports.js';

const SETTINGS = 'SELECT enabled, retention_days FROM prism.capture_settings';

const INSERT = `
INSERT INTO prism.request_bodies (request_id, messages, answer) VALUES ($1, $2, $3)
ON CONFLICT (request_id) DO NOTHING`;

// Retention is read when the purge runs, so shortening it takes effect on the next sweep. A body
// whose log row request retention already deleted goes too, so content never outlives its row.
const PURGE = `
WITH doomed AS (
  SELECT b.request_id FROM prism.request_bodies b
  WHERE b.created_at < now() - make_interval(days => (SELECT retention_days FROM prism.capture_settings))
    OR NOT EXISTS (SELECT 1 FROM prism.requests r WHERE r.id = b.request_id)
  ORDER BY b.created_at, b.request_id
  LIMIT $1 FOR UPDATE SKIP LOCKED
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
      const res = await pool.query(PURGE, [limit]);
      return res.rowCount ?? 0;
    },
  };
}
