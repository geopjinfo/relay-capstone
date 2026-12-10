import type pg from 'pg';
import { z } from 'zod';
import type {
  CaptureAdmin,
  CapturedBody,
  CaptureSettingsView,
  CaptureStore,
} from '../domain/ports.js';

const SETTINGS = 'SELECT enabled, retention_days FROM prism.capture_settings';

const INSERT = `
INSERT INTO prism.request_bodies (request_id, messages, answer) VALUES ($1, $2, $3)
ON CONFLICT (request_id) DO NOTHING`;

// No row lock in the purges: prism_gateway may delete bodies but not update them, and a lock
// needs UPDATE. Two sweeps that pick the same rows just wait on the first delete (D-2250).
// Retention is read when the purge runs, so shortening it takes effect on the next sweep; a
// missing settings row keeps the migration's 7 days rather than keeping bodies forever.
const PURGE_EXPIRED = `
WITH doomed AS (
  SELECT request_id FROM prism.request_bodies
  WHERE created_at < now() - make_interval(
    days => coalesce((SELECT retention_days FROM prism.capture_settings), 7))
  ORDER BY created_at, request_id
  LIMIT $1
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
  LIMIT $1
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

const UTC = `to_char(%s AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const VIEW = `SELECT enabled, retention_days, ${UTC.replace('%s', 'updated_at')} AS updated_at
FROM prism.capture_settings`;

// FOR UPDATE, so two admins changing it at once each see the other's change as their `before`.
const LOCK = `${VIEW} FOR UPDATE`;

const SET = `
UPDATE prism.capture_settings
SET enabled = $1, retention_days = $2, updated_at = clock_timestamp()
RETURNING enabled, retention_days, ${UTC.replace('%s', 'updated_at')} AS updated_at`;

const CONTENT = `
SELECT request_id, messages, answer, ${UTC.replace('%s', 'created_at')} AS created_at
FROM prism.request_bodies WHERE request_id = $1`;

const SettingsRow = z.object({
  enabled: z.boolean(),
  retention_days: z.number().int(),
  updated_at: z.string(),
});

const BodyRow = z.object({
  request_id: z.string(),
  messages: z.array(z.object({ role: z.string(), content: z.string() })),
  answer: z.string().nullable(),
  created_at: z.string(),
});

const toView = (row: unknown): CaptureSettingsView => {
  const r = SettingsRow.parse(row);
  return { enabled: r.enabled, retentionDays: r.retention_days, updatedAt: r.updated_at };
};

// The migration inserts the row and the gateway's login can't insert another, so a missing one
// was removed by hand; saying so beats acting on a default nobody can see.
const MISSING = 'prism.capture_settings has no row; rerun the gateway migrations';

export function createCaptureAdmin(pool: pg.Pool): CaptureAdmin {
  return {
    async view() {
      const row: unknown = (await pool.query(VIEW)).rows[0];
      if (row === undefined) throw new Error(MISSING);
      return toView(row);
    },
    async update(change) {
      const client = await pool.connect();
      let result: { before: CaptureSettingsView; after: CaptureSettingsView };
      try {
        await client.query('BEGIN');
        const locked: unknown = (await client.query(LOCK)).rows[0];
        if (locked === undefined) throw new Error(MISSING);
        const before = toView(locked);
        const res = await client.query(SET, [
          change.enabled ?? before.enabled,
          change.retentionDays ?? before.retentionDays,
        ]);
        const after = toView(res.rows[0]);
        await client.query('COMMIT');
        result = { before, after };
      } catch (err) {
        // A connection whose ROLLBACK failed may still be inside the transaction; drop it.
        const stuck = await client.query('ROLLBACK').then(
          () => undefined,
          (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
        );
        client.release(stuck);
        throw err;
      }
      client.release();
      return result;
    },
    async content(requestId) {
      const row: unknown = (await pool.query(CONTENT, [requestId])).rows[0];
      if (row === undefined) return undefined;
      const r = BodyRow.parse(row);
      return {
        requestId: r.request_id,
        messages: r.messages,
        answer: r.answer,
        createdAt: r.created_at,
      };
    },
  };
}
