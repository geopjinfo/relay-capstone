// The capture and content admin routes against the real schema (REQ-424 part one).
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
  await db.pool.query('UPDATE prism.capture_settings SET enabled = false, retention_days = 7');
});

const put = (payload: Record<string, unknown>) =>
  app.inject({ method: 'PUT', url: '/admin/capture', headers: AUTH, payload });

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
    expect(await createCaptureRepository(db.pool).settings()).toEqual({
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

  it('REQ-424: two changes at once each see the other as their before, never the same row', async () => {
    const [a, b] = await Promise.all([put({ retention_days: 11 }), put({ retention_days: 22 })]);
    const outs = [a, b].map((r) =>
      r.json<{ before: { retention_days: number }; after: { retention_days: number } }>(),
    );
    const befores = outs.map((o) => o.before.retention_days).sort((x, y) => x - y);
    // One ran first from 7; the other saw the first one's value.
    expect(befores[0]).toBe(7);
    expect([11, 22]).toContain(befores[1]);
    const last = outs.find((o) => o.before.retention_days !== 7);
    const read = await app.inject({ method: 'GET', url: '/admin/capture', headers: AUTH });
    expect(read.json<{ retention_days: number }>().retention_days).toBe(last?.after.retention_days);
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
    expect(await createCaptureRepository(db.pool).settings()).toEqual({
      enabled: false,
      retentionDays: 7,
    });
  });
});

describe('GET /admin/requests/{id}/content', () => {
  it('REQ-424: returns the stored, masked text of one call, and 404 once there is none', async () => {
    await createCaptureRepository(db.pool).write({
      requestId: ID,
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
