// The capture and content admin routes against the real schema (REQ-424 parts one and five).
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createAdminController } from '../../src/controllers/admin-controller.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import {
  createCaptureAdmin,
  createCaptureRepository,
} from '../../src/repositories/capture-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import type { PrismFastify } from '../../src/routes/chat-routes.js';
import type { GatewayService } from '../../src/services/gateway-service.js';
import { createRequestLogService } from '../../src/services/request-log-service.js';
import { createPrismDb, type PrismDb } from '../support/prism-db.js';

const TOKEN = 'admin-' + 'c'.repeat(40);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const unused: GatewayService = { chat: () => Promise.reject(new Error('not called')) };
const ID = '5f0c6a1e-2b3d-4c5e-8f9a-0b1c2d3e4f5a';
const UTC_MICROS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

let db: PrismDb;
let app: PrismFastify;

beforeAll(async () => {
  db = await createPrismDb();
  app = buildApp({
    logger: pino({ level: 'silent' }),
    chat: createChatController(unused),
    admin: createAdminController(
      TOKEN,
      createRequestLogService(createRequestRepository(db.pool)),
      createCaptureAdmin(db.pool),
    ),
  });
}, 60_000);

afterAll(async () => {
  await app.close();
  await db.drop();
});

beforeEach(async () => {
  await db.pool.query('DELETE FROM prism.request_bodies');
  await db.pool.query(`DELETE FROM prism.capture_settings WHERE workspace_id <> 'ws_default'`);
  await db.pool.query('UPDATE prism.capture_settings SET enabled = false, retention_days = 7');
});

const put = (payload: Record<string, unknown>, workspace?: string) =>
  app.inject({
    method: 'PUT',
    url: workspace === undefined ? '/admin/capture' : `/admin/capture?workspace_id=${workspace}`,
    headers: AUTH,
    payload,
  });

describe('GET and PUT /admin/capture', () => {
  it('REQ-424: reads the row and answers a change with the row before and after it', async () => {
    const read = await app.inject({ method: 'GET', url: '/admin/capture', headers: AUTH });
    expect(read.statusCode).toBe(200);
    expect(read.headers['cache-control']).toBe('no-store');
    const now = read.json<{ enabled: boolean; retention_days: number; updated_at: string }>();
    expect(now).toMatchObject({ enabled: false, retention_days: 7 });
    expect(now.updated_at).toMatch(UTC_MICROS);

    const changed = await put({ enabled: true, retention_days: 30 });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({
      before: { enabled: false, retention_days: 7 },
      after: { enabled: true, retention_days: 30 },
    });
    // The store the gateway reads on each call sees the change.
    expect(await createCaptureRepository(db.pool).settings('ws_default')).toEqual({
      enabled: true,
      retentionDays: 30,
    });
    // A field left out keeps its value.
    const half = await put({ enabled: false });
    expect(half.json()).toMatchObject({
      before: { enabled: true, retention_days: 30 },
      after: { enabled: false, retention_days: 30 },
    });
  });

  it('REQ-424: a change waits for the row lock and reports the row it actually replaced', async () => {
    const holder = await db.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM prism.capture_settings FOR UPDATE');
      let settled = false;
      const pending = put({ enabled: true }).then((r) => {
        settled = true;
        return r;
      });
      // Long enough for the PUT to reach the lock; it must still be waiting.
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false);
      await holder.query('UPDATE prism.capture_settings SET retention_days = 45');
      await holder.query('COMMIT');
      const res = await pending;
      expect(res.json()).toMatchObject({
        before: { enabled: false, retention_days: 45 },
        after: { enabled: true, retention_days: 45 },
      });
    } finally {
      holder.release();
    }
  });

  it('REQ-424: a bad change or a missing token is refused and changes nothing', async () => {
    expect((await put({ retention_days: 365 })).statusCode).toBe(400);
    expect((await put({})).statusCode).toBe(400);
    const anon = await app.inject({
      method: 'PUT',
      url: '/admin/capture',
      payload: { enabled: true },
    });
    expect(anon.statusCode).toBe(401);
    expect(await createCaptureRepository(db.pool).settings('ws_default')).toEqual({
      enabled: false,
      retentionDays: 7,
    });
  });
});

describe('GET /admin/requests/{id}/content', () => {
  it('REQ-424: returns the stored, masked text of one call, and 404 once there is none', async () => {
    await createCaptureRepository(db.pool).write({
      requestId: ID,
      workspaceId: 'ws_default',
      messages: [{ role: 'user', content: 'use {"$secret":"[Redacted]"}' }],
      answer: 'done',
    });
    const res = await app.inject({
      method: 'GET',
      url: `/admin/requests/${ID}/content`,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json<{ created_at: string }>();
    expect(body).toMatchObject({
      request_id: ID,
      messages: [{ role: 'user', content: 'use {"$secret":"[Redacted]"}' }],
      answer: 'done',
    });
    expect(body.created_at).toMatch(UTC_MICROS);

    await db.pool.query('DELETE FROM prism.request_bodies');
    const gone = await app.inject({
      method: 'GET',
      url: `/admin/requests/${ID}/content`,
      headers: AUTH,
    });
    expect(gone.statusCode).toBe(404);
    const bad = await app.inject({
      method: 'GET',
      url: '/admin/requests/not-a-uuid/content',
      headers: AUTH,
    });
    expect(bad.statusCode).toBe(400);
    const anon = await app.inject({ method: 'GET', url: `/admin/requests/${ID}/content` });
    expect(anon.statusCode).toBe(401);
  });
});

describe('capture per workspace (REQ-424 part five)', () => {
  const get = (url: string) => app.inject({ method: 'GET', url, headers: AUTH });

  it("REQ-424: a workspace's first change creates its row, from off, and leaves other workspaces alone", async () => {
    const unset = await get('/admin/capture?workspace_id=ws_b');
    expect(unset.statusCode).toBe(200);
    expect(unset.json()).toEqual({ enabled: false, retention_days: 7, updated_at: null });

    const on = await put({ enabled: true, retention_days: 14 }, 'ws_b');
    expect(on.statusCode).toBe(200);
    const change = on.json<{ before: unknown; after: { updated_at: string } }>();
    expect(change.before).toEqual({ enabled: false, retention_days: 7, updated_at: null });
    expect(change.after).toMatchObject({ enabled: true, retention_days: 14 });
    expect(change.after.updated_at).toMatch(UTC_MICROS);

    const repo = createCaptureRepository(db.pool);
    expect(await repo.settings('ws_b')).toEqual({ enabled: true, retentionDays: 14 });
    expect(await repo.settings('ws_default')).toEqual({ enabled: false, retentionDays: 7 });
    // Without a workspace the default one is meant, as before part five.
    expect((await get('/admin/capture')).json()).toMatchObject({ enabled: false });
    expect((await get('/admin/capture?workspace_id=ws_default')).json()).toMatchObject({
      enabled: false,
    });
  });

  it('REQ-424: of two first changes at once, only the one that made the row reports it as never changed', async () => {
    // Hold a first insert open, so the change below must wait on it and then find the row.
    const holder = await db.pool.connect();
    type Change = {
      before: { enabled: boolean; retention_days: number; updated_at: string | null };
      after: { enabled: boolean; retention_days: number; updated_at: string };
    };
    try {
      await holder.query('BEGIN');
      await holder.query(
        `INSERT INTO prism.capture_settings (workspace_id, enabled) VALUES ('ws_race', true)`,
      );
      let settled = false;
      const pending = put({ retention_days: 30 }, 'ws_race').then((r) => {
        settled = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false);
      await holder.query('COMMIT');
      const second = (await pending).json<Change>();
      expect(second.before).toMatchObject({ enabled: true, retention_days: 7 });
      expect(second.before.updated_at).toMatch(UTC_MICROS);
      expect(second.after).toMatchObject({ enabled: true, retention_days: 30 });
    } finally {
      holder.release();
    }
    // Two api changes racing to create a row: exactly one reports it as new.
    const [a, b] = await Promise.all([
      put({ enabled: true }, 'ws_race2'),
      put({ retention_days: 30 }, 'ws_race2'),
    ]);
    const answers = [a.json<Change>(), b.json<Change>()];
    const fresh = answers.filter((c) => c.before.updated_at === null);
    expect(fresh).toHaveLength(1);
    const later = answers.find((c) => c.before.updated_at !== null);
    expect(later?.before).toEqual(fresh[0]?.after);
    expect(await createCaptureRepository(db.pool).settings('ws_race2')).toEqual({
      enabled: true,
      retentionDays: 30,
    });
  });

  it("REQ-424: DELETE takes back a workspace's row and its bodies only while the row is the one the change made", async () => {
    const made = (await put({ enabled: true }, 'ws_undo')).json<{
      after: { updated_at: string };
    }>().after.updated_at;
    await createCaptureRepository(db.pool).write({
      requestId: ID,
      workspaceId: 'ws_undo',
      messages: [{ role: 'user', content: 'window' }],
      answer: null,
    });
    const del = (workspace: string, at: string) =>
      app.inject({
        method: 'DELETE',
        url: `/admin/capture?workspace_id=${workspace}&updated_at=${encodeURIComponent(at)}`,
        headers: AUTH,
      });
    // A row changed since keeps its newer time, so a stale delete leaves it.
    expect((await del('ws_undo', '2026-01-01T00:00:00.000000Z')).json()).toEqual({
      removed: false,
    });
    const res = await del('ws_undo', made);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: true });
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/admin/capture?workspace_id=ws_undo',
          headers: AUTH,
        })
      ).json(),
    ).toEqual({ enabled: false, retention_days: 7, updated_at: null });
    const bodies = await db.pool.query('SELECT 1 FROM prism.request_bodies');
    expect(bodies.rows).toEqual([]);
    expect(
      (await app.inject({ method: 'DELETE', url: '/admin/capture', headers: AUTH })).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/admin/capture?workspace_id=ws_undo&updated_at=${encodeURIComponent(made)}`,
        })
      ).statusCode,
    ).toBe(401);
  });

  it("REQ-424: a body is read back only by its own workspace; another workspace's read is a 404", async () => {
    await put({ enabled: true }, 'ws_b');
    await createCaptureRepository(db.pool).write({
      requestId: ID,
      workspaceId: 'ws_b',
      messages: [{ role: 'user', content: 'b only' }],
      answer: null,
    });
    const own = await get(`/admin/requests/${ID}/content?workspace_id=ws_b`);
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ request_id: ID, answer: null });
    expect((await get(`/admin/requests/${ID}/content?workspace_id=ws_c`)).statusCode).toBe(404);
    expect((await get(`/admin/requests/${ID}/content`)).statusCode).toBe(404);
  });

  it('REQ-424: a malformed or repeated workspace_id is refused on every capture route', async () => {
    for (const q of ['workspace_id=-x', 'workspace_id=a&workspace_id=b', 'other=1']) {
      expect((await get(`/admin/capture?${q}`)).statusCode).toBe(400);
      expect((await get(`/admin/requests/${ID}/content?${q}`)).statusCode).toBe(400);
      const change = await app.inject({
        method: 'PUT',
        url: `/admin/capture?${q}`,
        headers: AUTH,
        payload: { enabled: true },
      });
      expect(change.statusCode).toBe(400);
    }
    const rows = await db.pool.query('SELECT workspace_id FROM prism.capture_settings');
    expect(rows.rows).toEqual([{ workspace_id: 'ws_default' }]);
  });

  it("REQ-424: the gateway's own login can create a workspace's row and change it", async () => {
    const url = new URL(db.url);
    url.searchParams.set('options', '-c role=prism_gateway');
    const gateway = new pg.Pool({ connectionString: url.toString(), max: 1 });
    gateway.on('error', () => undefined);
    try {
      const out = await createCaptureAdmin(gateway).update('ws_gw', { enabled: true });
      expect(out.after).toMatchObject({ enabled: true, retentionDays: 7 });
      expect((await createCaptureAdmin(gateway).view('ws_gw')).enabled).toBe(true);
      expect(await createCaptureAdmin(gateway).remove('ws_gw', out.after.updatedAt ?? '')).toBe(
        true,
      );
    } finally {
      await gateway.end();
    }
  });
});
