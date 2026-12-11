import type pg from 'pg';
import { z } from 'zod';
import type {
  CaptureAdmin,
  CapturedBody,
  CaptureSettingsView,
  CaptureStore,
} from '../domain/ports.js';

const SETTINGS = `SELECT enabled, retention_days FROM prism.capture_settings WHERE workspace_id = $1`;

const INSERT = `
INSERT INTO prism.request_bodies (request_id, workspace_id, messages, answer)
VALUES ($1, $2, $3, $4)
ON CONFLICT (request_id) DO NOTHING`;

// No row lock in the purges: prism_gateway may delete bodies but not update them, and a lock
// needs UPDATE. Two sweeps that pick the same rows just wait on the first delete (D-2250).
// Retention is read when the purge runs, so shortening it takes effect on the next sweep. Each
// body has its workspace's settings row (foreign key), so walking the rows reaches every body, and
// each workspace's oldest bodies come off its own index range.
const PURGE_EXPIRED = `
WITH doomed AS (
  SELECT d.request_id, d.created_at FROM prism.capture_settings s
  CROSS JOIN LATERAL (
    SELECT b.request_id, b.created_at FROM prism.request_bodies b
    WHERE b.workspace_id = s.workspace_id
      AND b.created_at < now() - make_interval(days => s.retention_days)
    ORDER BY b.created_at, b.request_id
    LIMIT $1
  ) d
  ORDER BY d.created_at, d.request_id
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
    async settings(workspaceId) {
      const res = await pool.query<{ enabled: boolean; retention_days: number }>(SETTINGS, [
        workspaceId,
      ]);
      const row = res.rows[0];
      // A workspace nobody has turned on has no row.
      return row === undefined
        ? { enabled: false, retentionDays: 7 }
        : { enabled: row.enabled, retentionDays: row.retention_days };
    },
    async write(body: CapturedBody) {
      await pool.query(INSERT, [
        body.requestId,
        body.workspaceId,
        JSON.stringify(body.messages),
        body.answer,
      ]);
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
FROM prism.capture_settings WHERE workspace_id = $1`;

// A workspace's first change creates its row; a second admin doing the same waits on this insert
// and then finds the row. RETURNING tells this change it made the row, so its `before` is "off".
const CREATE = `
INSERT INTO prism.capture_settings (workspace_id) VALUES ($1)
ON CONFLICT (workspace_id) DO NOTHING RETURNING workspace_id`;

// Two admins changing it at once each see the other's change as their `before`. NO KEY, so a
// body insert checking its foreign key (KEY SHARE) is not held up by an admin's change.
const LOCK = `${VIEW} FOR NO KEY UPDATE`;

const SET = `
UPDATE prism.capture_settings
SET enabled = $2, retention_days = $3, updated_at = clock_timestamp()
WHERE workspace_id = $1
RETURNING enabled, retention_days, ${UTC.replace('%s', 'updated_at')} AS updated_at`;

// Matched on the text the admin was shown, so a change since then (a newer time) keeps the row.
const REMOVE = `
DELETE FROM prism.capture_settings
WHERE workspace_id = $1 AND ${UTC.replace('%s', 'updated_at')} = $2`;

const CONTENT = `
SELECT request_id, messages, answer, ${UTC.replace('%s', 'created_at')} AS created_at
FROM prism.request_bodies WHERE request_id = $1 AND workspace_id = $2`;

const SettingsRow = z.object({
  enabled: z.boolean(),
  retention_days: z.number().int(),
  updated_at: z.string(),
});

// What a workspace with no row has: the migration's defaults, never changed.
const UNSET: CaptureSettingsView = { enabled: false, retentionDays: 7, updatedAt: null };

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

export function createCaptureAdmin(pool: pg.Pool): CaptureAdmin {
  return {
    async view(workspaceId) {
      const row: unknown = (await pool.query(VIEW, [workspaceId])).rows[0];
      return row === undefined ? UNSET : toView(row);
    },
    async update(workspaceId, change) {
      const client = await pool.connect();
      let result: { before: CaptureSettingsView; after: CaptureSettingsView };
      try {
        await client.query('BEGIN');
        const created = ((await client.query(CREATE, [workspaceId])).rowCount ?? 0) > 0;
        const locked: unknown = (await client.query(LOCK, [workspaceId])).rows[0];
        // An api undo can delete the row between the insert and this lock; the admin retries.
        if (locked === undefined) throw new Error(`capture row for ${workspaceId} vanished`);
        // A row this change created was the defaults a moment ago, never changed by anyone.
        const before = created ? { ...toView(locked), updatedAt: null } : toView(locked);
        const res = await client.query(SET, [
          workspaceId,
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
    async remove(workspaceId, updatedAt) {
      return ((await pool.query(REMOVE, [workspaceId, updatedAt])).rowCount ?? 0) > 0;
    },
    async content(workspaceId, requestId) {
      const row: unknown = (await pool.query(CONTENT, [requestId, workspaceId])).rows[0];
      if (row === undefined) return undefined;
      const r = BodyRow.parse(row);
      return {
        requestId: r.request_id,
        workspaceId,
        messages: r.messages,
        answer: r.answer,
        createdAt: r.created_at,
      };
    },
  };
}
