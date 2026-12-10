// Prompt capture against the real schema (REQ-419 part three).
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
  await db.pool.query('UPDATE prism.capture_settings SET enabled = false, retention_days = 7');
});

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

const body = (requestId: string) => ({
  requestId,
  messages: [{ role: 'user', content: 'hi' }],
  answer: 'hello',
});

describe('prompt capture store', () => {
  it('REQ-419: capture starts off with a 7-day retention, and a body is stored against its log row', async () => {
    const capture = createCaptureRepository(db.pool);
    expect(await capture.settings()).toEqual({ enabled: false, retentionDays: 7 });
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

  it('REQ-419: without a settings row the purge keeps to the default 7 days', async () => {
    const capture = createCaptureRepository(db.pool);
    await logRow('aged');
    await capture.write(body('aged'));
    await db.pool.query(`UPDATE prism.request_bodies SET created_at = now() - interval '8 days'`);
    await db.pool.query('DELETE FROM prism.capture_settings');
    try {
      expect(await capture.purge(10)).toBe(1);
    } finally {
      await db.pool.query('INSERT INTO prism.capture_settings DEFAULT VALUES');
    }
  });

  it('REQ-419: retention outside 1 to 90 days and a second settings row are refused', async () => {
    await expect(
      db.pool.query('UPDATE prism.capture_settings SET retention_days = 91'),
    ).rejects.toThrow(/check/);
    await expect(
      db.pool.query('INSERT INTO prism.capture_settings (singleton) VALUES (true)'),
    ).rejects.toThrow(/duplicate/);
  });
});
