// Prompt capture against the real schema (REQ-419 part three, REQ-424 part five).
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCaptureRepository } from '../../src/repositories/capture-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import { createPrismDb, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;
beforeAll(async () => {
  db = await createPrismDb();
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM prism.request_bodies');
  await db.pool.query('DELETE FROM prism.requests');
  await db.pool.query(`DELETE FROM prism.capture_settings WHERE workspace_id <> 'ws_default'`);
  await db.pool.query('UPDATE prism.capture_settings SET enabled = false, retention_days = 7');
});

async function turnOn(workspaceId: string, retentionDays: number): Promise<void> {
  await db.pool.query(
    `INSERT INTO prism.capture_settings (workspace_id, enabled, retention_days) VALUES ($1, true, $2)
     ON CONFLICT (workspace_id) DO UPDATE SET enabled = true, retention_days = $2`,
    [workspaceId, retentionDays],
  );
}

async function logRow(id: string): Promise<void> {
  await createRequestRepository(db.pool).write({
    workspaceId: null,
    id,
    keyId: null,
    alias: 'fast',
    provider: 'alpha',
    model: 'alpha-small',
    status: 200,
    errorCode: null,
    promptTokens: 1,
    completionTokens: 1,
    costMicros: 1n,
    fallback: false,
    latencyMs: 1,
    idempotencyKey: null,
    traceId: null,
    otelTraceId: null,
    cacheHit: false,
    cache: 'bypass',
    routeReason: null,
    attempts: 1,
    chargedMicros: 0n,
    chargeStatus: 'settled',
    replayed: false,
  });
}

const body = (requestId: string, workspaceId = 'ws_default') => ({
  requestId,
  workspaceId,
  messages: [{ role: 'user', content: 'hi' }],
  answer: 'hello',
});

describe('prompt capture store', () => {
  it('REQ-419: capture starts off with a 7-day retention, and a body is stored against its log row', async () => {
    const capture = createCaptureRepository(db.pool);
    expect(await capture.settings('ws_default')).toEqual({ enabled: false, retentionDays: 7 });
    await logRow('a');
    await capture.write(body('a'));
    // A repeat write for the same call is ignored rather than failing the reply.
    await capture.write({ ...body('a'), answer: 'other' });
    const rows = await db.pool.query(
      'SELECT request_id, messages, answer FROM prism.request_bodies',
    );
    expect(rows.rows).toEqual([
      { request_id: 'a', messages: [{ role: 'user', content: 'hi' }], answer: 'hello' },
    ]);
  });

  it('REQ-419: the purge follows the capture retention read at purge time, oldest first, in batches', async () => {
    const capture = createCaptureRepository(db.pool);
    for (const [id, age] of [
      ['old1', 10],
      ['old2', 9],
      ['mid', 4],
      ['new', 0],
    ] as const) {
      await logRow(id);
      await capture.write(body(id));
      await db.pool.query(
        `UPDATE prism.request_bodies SET created_at = now() - make_interval(days => $2)
         WHERE request_id = $1`,
        [id, age],
      );
    }
    expect(await capture.purge(1)).toBe(1);
    expect(await capture.purge(10)).toBe(1);
    expect(await capture.purge(10)).toBe(0);
    await db.pool.query('UPDATE prism.capture_settings SET retention_days = 3');
    expect(await capture.purge(10)).toBe(1);
    const left = await db.pool.query<{ request_id: string }>(
      'SELECT request_id FROM prism.request_bodies ORDER BY 1',
    );
    expect(left.rows.map((r) => r.request_id)).toEqual(['new']);
  });

  it('REQ-419: the next capture purge removes a body whose log row request retention deleted', async () => {
    const capture = createCaptureRepository(db.pool);
    await logRow('gone');
    await capture.write(body('gone'));
    await logRow('kept');
    await capture.write(body('kept'));
    await db.pool.query(
      `UPDATE prism.requests SET created_at = now() - interval '40 days' WHERE id = 'gone'`,
    );
    await db.pool.query('SELECT prism.purge_retention_batch(30, 10)');
    expect(await capture.purge(10)).toBe(1);
    const left = await db.pool.query<{ request_id: string }>(
      'SELECT request_id FROM prism.request_bodies',
    );
    expect(left.rows).toEqual([{ request_id: 'kept' }]);
  });

  it("REQ-419: the gateway's own login runs both purges, though it may not update a body", async () => {
    // prism_gateway has SELECT, INSERT, DELETE on request_bodies; a row lock would need UPDATE.
    const url = new URL(db.url);
    url.searchParams.set('options', '-c role=prism_gateway');
    const gateway = new pg.Pool({ connectionString: url.toString(), max: 1 });
    gateway.on('error', () => undefined);
    try {
      const capture = createCaptureRepository(gateway);
      await logRow('expired');
      await capture.write(body('expired'));
      await logRow('orphan');
      await capture.write(body('orphan'));
      await db.pool.query(
        `UPDATE prism.request_bodies SET created_at = now() - interval '8 days' WHERE request_id = 'expired'`,
      );
      await db.pool.query(`DELETE FROM prism.requests WHERE id = 'orphan'`);
      expect(await capture.purge(10)).toBe(2);
      const left = await db.pool.query('SELECT request_id FROM prism.request_bodies');
      expect(left.rows).toEqual([]);
    } finally {
      await gateway.end();
    }
  });

  it('REQ-419: an update that leaves updated_at out still moves it, and a stale one is not kept', async () => {
    // Microseconds, read in SQL: a Date would round two quick updates to the same millisecond.
    const at = async () =>
      BigInt(
        (
          await db.pool.query<{ at: string }>(
            `SELECT (extract(epoch FROM updated_at) * 1000000)::bigint::text AS at
             FROM prism.capture_settings WHERE workspace_id = 'ws_default'`,
          )
        ).rows[0]?.at ?? '0',
      );
    const start = await at();
    await db.pool.query(
      `UPDATE prism.capture_settings SET updated_at = now() - interval '1 day' WHERE workspace_id = 'ws_default'`,
    );
    const before = await at();
    expect(before).toBeGreaterThan(start);
    await turnOn('ws_default', 30);
    const after = await at();
    expect(after).toBeGreaterThan(before);
    // The gateway's own login updates the row too; its change moves the time the same way.
    const url = new URL(db.url);
    url.searchParams.set('options', '-c role=prism_gateway');
    const gateway = new pg.Pool({ connectionString: url.toString(), max: 1 });
    gateway.on('error', () => undefined);
    try {
      await gateway.query(
        `UPDATE prism.capture_settings SET enabled = false WHERE workspace_id = 'ws_default'`,
      );
    } finally {
      await gateway.end();
    }
    expect(await at()).toBeGreaterThan(after);
  });

  it('REQ-419: retention outside 1 to 90 days, a second row for a workspace and a malformed workspace id are refused', async () => {
    await expect(
      db.pool.query('UPDATE prism.capture_settings SET retention_days = 91'),
    ).rejects.toThrow(/check/);
    await expect(
      db.pool.query(`INSERT INTO prism.capture_settings (workspace_id) VALUES ('ws_default')`),
    ).rejects.toThrow(/duplicate/);
    await expect(
      db.pool.query(`INSERT INTO prism.capture_settings (workspace_id) VALUES ('-bad id')`),
    ).rejects.toThrow(/check/);
  });
});

describe('prompt capture per workspace (REQ-424 part five)', () => {
  it('REQ-424: each workspace has its own switch, and one nobody turned on reads as off with no row', async () => {
    const capture = createCaptureRepository(db.pool);
    await turnOn('ws_b', 14);
    expect(await capture.settings('ws_b')).toEqual({ enabled: true, retentionDays: 14 });
    expect(await capture.settings('ws_default')).toEqual({ enabled: false, retentionDays: 7 });
    expect(await capture.settings('ws_never')).toEqual({ enabled: false, retentionDays: 7 });
  });

  it("REQ-424: a body names its workspace and can't be stored for a workspace without a settings row", async () => {
    const capture = createCaptureRepository(db.pool);
    await turnOn('ws_b', 7);
    await logRow('b1');
    await capture.write(body('b1', 'ws_b'));
    const rows = await db.pool.query('SELECT request_id, workspace_id FROM prism.request_bodies');
    expect(rows.rows).toEqual([{ request_id: 'b1', workspace_id: 'ws_b' }]);
    await logRow('x1');
    await expect(capture.write(body('x1', 'ws_never'))).rejects.toThrow(/foreign key/);
  });

  it("REQ-424: the purge keeps each workspace's own retention, and deleting a workspace's row deletes its bodies", async () => {
    const capture = createCaptureRepository(db.pool);
    await turnOn('ws_long', 30);
    await turnOn('ws_short', 1);
    for (const [id, ws, age] of [
      ['default-old', 'ws_default', 8],
      ['long-old', 'ws_long', 10],
      ['short-old', 'ws_short', 2],
      ['short-new', 'ws_short', 0],
    ] as const) {
      await logRow(id);
      await capture.write(body(id, ws));
      await db.pool.query(
        `UPDATE prism.request_bodies SET created_at = now() - make_interval(days => $2)
         WHERE request_id = $1`,
        [id, age],
      );
    }
    // Oldest first across workspaces: the default's 8-day body goes before the 2-day one.
    expect(await capture.purge(1)).toBe(1);
    const first = await db.pool.query<{ request_id: string }>(
      'SELECT request_id FROM prism.request_bodies ORDER BY 1',
    );
    expect(first.rows.map((r) => r.request_id)).toEqual(['long-old', 'short-new', 'short-old']);
    expect(await capture.purge(10)).toBe(1);
    expect(await capture.purge(10)).toBe(0);
    await db.pool.query(`DELETE FROM prism.capture_settings WHERE workspace_id = 'ws_long'`);
    const left = await db.pool.query<{ request_id: string }>(
      'SELECT request_id FROM prism.request_bodies ORDER BY 1',
    );
    expect(left.rows.map((r) => r.request_id)).toEqual(['short-new']);
  });
});
